/* artnet.c — Art-Net DMX output transport (see artnet.h). */

#include "artnet.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#ifdef MSG_DONTWAIT
#define RECV_NONBLOCK MSG_DONTWAIT
#else
#define RECV_NONBLOCK 0
#endif

#define REPLY_LEN 239   /* Art-Net 3/4 ArtPollReply wire length */

/* ── helpers ───────────────────────────────────────────────────────── */

uint32_t artnet_parse_ip(const char *s, uint32_t fallback)
{
    struct in_addr ia;
    if (s && *s && inet_pton(AF_INET, s, &ia) == 1)
        return ia.s_addr;
    return fallback;
}

/* Copy a NUL-terminated string into a pre-zeroed fixed-size wire field. */
static void put_zstr(uint8_t *dst, const char *src, size_t cap)
{
    if (!cap || !src) return;
    const char *end = (const char *)memchr(src, '\0', cap - 1);
    size_t n = end ? (size_t)(end - src) : (cap - 1);
    memcpy(dst, src, n);
}

/* ── ArtPollReply prebuilder ───────────────────────────────────────── */

static void build_poll_reply(uint8_t out[REPLY_LEN], uint32_t my_ip,
                             const uint8_t mac[6],
                             uint8_t net, uint8_t subnet, uint8_t uni)
{
    memset(out, 0, REPLY_LEN);
    memcpy(out, "Art-Net", 8);
    out[8]  = 0x00;                             /* OpPollReply 0x2100 LE     */
    out[9]  = 0x21;
    memcpy(out + 10, &my_ip, 4);                /* IPAddress[4] (network BE) */
    out[14] = (uint8_t)(ARTNET_PORT & 0xFFu);   /* Port 0x1936 LE            */
    out[15] = (uint8_t)((ARTNET_PORT >> 8) & 0xFFu);
    out[16] = 0x00;                             /* VersInfoH                 */
    out[17] = 0x01;                             /* VersInfoL                 */
    out[18] = (uint8_t)(net & 0x7Fu);           /* NetSwitch                 */
    out[19] = (uint8_t)(subnet & 0x0Fu);        /* SubSwitch                 */
    out[20] = 0x00;                             /* OemHi                     */
    out[21] = 0x01;                             /* OemLo                     */
    /* 22: UbeaVersion, 23: Status1, 24..25: EstaMan — all 0 */
    put_zstr(out + 26,  "dmx-engine", 18);                     /* ShortName  */
    put_zstr(out + 44,  "dmx-engine Art-Net output node", 64); /* LongName   */
    put_zstr(out + 108, "#0003 [0000] OK", 64);                /* NodeReport */
    out[172] = 0x00;                            /* NumPortsHi                */
    out[173] = 0x01;                            /* NumPortsLo                */
    out[174] = 0x80;                            /* PortTypes[0]: DMX512 out  */
    out[182] = 0x80;                            /* GoodOutputA[0]: data tx   */
    out[190] = (uint8_t)(uni & 0x0Fu);          /* SwOut[0]                  */
    /* 194..200: AcnPriority, SwMacro, SwRemote, Spare[3], Style (StNode=0) */
    memcpy(out + 201, mac, 6);                  /* MAC[6]                    */
    memcpy(out + 207, &my_ip, 4);               /* BindIp[4]                 */
    out[211] = 1;                               /* BindIndex (1 = root)      */
    out[212] = 0x08;                            /* Status2: 15-bit Port-Addr */
    /* 213..238: Filler[26] — 0 */
}

/* ── node (socket) ─────────────────────────────────────────────────── */

struct artnet_node_s {
    int     fd;                    /* UDP socket (send + poll receive)     */
    uint8_t got_bind;              /* 1 = bound ARTNET_PORT (polls active) */
    uint8_t poll_reply[REPLY_LEN]; /* prebuilt ArtPollReply wire frame     */
};

/* Sniff outbound IPv4 via UDP route lookup (transmits nothing). Falls back
   to common Art-Net / private prefixes for air-gapped lighting LANs with
   no default gateway. */
static uint32_t host_ipv4(void)
{
    static const uint32_t probes[] = {
        0x08080808u, /* 8.8.8.8     (default route)     */
        0x02000001u, /* 2.0.0.1     (Art-Net primary)   */
        0x0a000001u, /* 10.0.0.1    (Art-Net secondary) */
        0xc0a80101u, /* 192.168.1.1                     */
        0xc0a80001u, /* 192.168.0.1                     */
    };

#ifdef SOCK_CLOEXEC
    int fd = socket(AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
#else
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
#endif
    if (fd < 0) return 0;

    struct sockaddr_in sa = {
        .sin_family = AF_INET,
        .sin_port   = htons(9), /* discard port */
    };
    uint32_t ip = 0;
    for (size_t i = 0; i < sizeof probes / sizeof probes[0]; i++) {
        sa.sin_addr.s_addr = htonl(probes[i]);
        if (connect(fd, (const struct sockaddr *)&sa, sizeof sa) == 0) {
            struct sockaddr_in local;
            socklen_t ll = sizeof local;
            if (getsockname(fd, (struct sockaddr *)&local, &ll) == 0)
                ip = local.sin_addr.s_addr;
            break;
        }
    }
    close(fd);
    return ip;
}

artnet_node_t *artnet_create(void)
{
    artnet_node_t *n = (artnet_node_t *)calloc(1, sizeof *n);
    if (!n) return NULL;

#if defined(SOCK_NONBLOCK) && defined(SOCK_CLOEXEC)
    n->fd = socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
#else
    n->fd = socket(AF_INET, SOCK_DGRAM, 0);
#endif
    if (n->fd < 0) { free(n); return NULL; }

#if !defined(SOCK_NONBLOCK) || !defined(SOCK_CLOEXEC)
    int fl = fcntl(n->fd, F_GETFL, 0);
    if (fl >= 0) fcntl(n->fd, F_SETFL, fl | O_NONBLOCK);
#ifdef FD_CLOEXEC
    fcntl(n->fd, F_SETFD, FD_CLOEXEC);
#endif
#endif

    int on = 1;
    setsockopt(n->fd, SOL_SOCKET, SO_BROADCAST, &on, sizeof on);
    setsockopt(n->fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);

    /* Bind canonical Art-Net port so ArtPoll reaches us; fallback to an
       ephemeral port for send-only operation if another app owns 6454. */
    struct sockaddr_in sa = {
        .sin_family = AF_INET,
        .sin_port   = htons(ARTNET_PORT),
        .sin_addr   = { .s_addr = htonl(INADDR_ANY) },
    };
    if (bind(n->fd, (const struct sockaddr *)&sa, sizeof sa) == 0) {
        n->got_bind = 1;
        uint32_t my_ip = host_ipv4();
        uint8_t mac[6] = { 0x02, 0x00, 0, 0, 0, 0 }; /* locally administered */
        memcpy(mac + 2, &my_ip, 4);
        build_poll_reply(n->poll_reply, my_ip, mac, 0, 0, 0);
    } else {
        sa.sin_port = 0;
        if (bind(n->fd, (const struct sockaddr *)&sa, sizeof sa) < 0) {
            close(n->fd);
            free(n);
            return NULL;
        }
        fprintf(stderr, "artnet: port %d busy — send-only (no ArtPoll replies)\n",
                ARTNET_PORT);
    }
    return n;
}

void artnet_destroy(artnet_node_t *n)
{
    if (!n) return;
    if (n->fd >= 0) close(n->fd);
    free(n);
}

/* ── ArtDmx transmit ───────────────────────────────────────────────── */

size_t artnet_build_dmx(uint8_t *out, uint8_t seq,
                        uint8_t net, uint8_t subnet, uint8_t uni,
                        const uint8_t dmx[512])
{
    /* Static 12-byte prefix: "Art-Net\0", OpDmx 0x5000 LE, ProtVer 14 BE */
    static const uint8_t hdr[12] = {
        'A', 'r', 't', '-', 'N', 'e', 't', '\0',
        0x00, 0x50,
        0x00, 0x0e
    };
    memcpy(out, hdr, sizeof hdr);
    out[12] = seq;
    out[13] = 0;                                         /* physical port 0 */
    out[14] = (uint8_t)(((subnet & 0x0Fu) << 4) | (uni & 0x0Fu));
    out[15] = (uint8_t)(net & 0x7Fu);
    out[16] = 0x02;                                      /* length 512 BE   */
    out[17] = 0x00;
    if (dmx != out + 18)
        memcpy(out + 18, dmx, 512);
    if (ARTNET_DMX_LEN > 18 + 512)
        memset(out + 18 + 512, 0, (size_t)(ARTNET_DMX_LEN - (18 + 512)));
    return ARTNET_DMX_LEN;
}

int artnet_send(artnet_node_t *node, uint32_t dst_ip, uint16_t port,
                const uint8_t *frame, size_t len)
{
    if (!node || node->fd < 0 || !frame || !len) return -1;
    struct sockaddr_in sa = {
        .sin_family = AF_INET,
        .sin_port   = htons(port),
        .sin_addr   = { .s_addr = dst_ip },
    };
    ssize_t r;
    do {
        r = sendto(node->fd, frame, len, 0,
                   (const struct sockaddr *)&sa, sizeof sa);
    } while (r < 0 && errno == EINTR);
    return r == (ssize_t)len ? 0 : -1;
}

/* ── ArtPoll drain & reply ─────────────────────────────────────────── */

int artnet_drain_polls(artnet_node_t *node)
{
    if (!node || node->fd < 0 || !node->got_bind) return 0;

    /* Match "Art-Net\0" + OpPoll (0x2000 LE) in one 10-byte compare. */
    static const uint8_t poll_hdr[10] = {
        'A', 'r', 't', '-', 'N', 'e', 't', '\0',
        0x00, 0x20
    };
    uint8_t in[16];
    int sent = 0;
    int budget = 256;

    while (budget > 0) {
        struct sockaddr_in src;
        socklen_t sl = sizeof src;
        ssize_t n = recvfrom(node->fd, in, sizeof in, RECV_NONBLOCK,
                             (struct sockaddr *)&src, &sl);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        budget--;

        if (n < (ssize_t)sizeof poll_hdr ||
            memcmp(in, poll_hdr, sizeof poll_hdr) != 0)
            continue;

        ssize_t r;
        do {
            r = sendto(node->fd, node->poll_reply, REPLY_LEN, 0,
                       (const struct sockaddr *)&src, sl);
        } while (r < 0 && errno == EINTR);
        if (r == REPLY_LEN) sent++;
    }
    return sent;
}
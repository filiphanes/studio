/* artnet.c — Art-Net DMX output transport (see artnet.h). */

#include "artnet.h"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <fcntl.h>
#include <unistd.h>

/* ── helpers ───────────────────────────────────────────────────────── */

uint32_t artnet_parse_ip(const char *s, uint32_t fallback)
{
    struct in_addr ia;
    if (s && inet_pton(AF_INET, s, &ia) == 1) return ia.s_addr;
    return fallback;
}

/* Put a fixed-size, zero-padded network field (Art-Net strings are
   NUL-terminated, NOT length-prefixed). */
static void put_pad(uint8_t *dst, const char *src, size_t cap)
{
    size_t n = src ? strlen(src) : 0;
    if (n > cap - 1) n = cap - 1;
    memset(dst, 0, cap);
    memcpy(dst, src, n);
}

/* ── node (socket) ─────────────────────────────────────────────────── */

struct artnet_node_s {
    int      fd;          /* UDP socket (send + poll receive)          */
    uint8_t  seq;         /* rolling ArtDmx sequence (per node)       */
    int      got_bind;    /* 1 = bound ARTNET_PORT, so polling works  */
    uint8_t  mac[6];      /* synthetic MAC for the ArtPollReply       */
    uint32_t my_ip;       /* host IP for the reply's IPS/BindIp fields */
};

/* Sniff the machine's outbound IPv4 for the ArtPollReply: connect() a
   scratch UDP socket to a public address and read the local endpoint
   back (the classic portable trick — no ioctl needed). */
static uint32_t host_ipv4(void)
{
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return 0;
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_port = htons(9);                     /* discard port */
    if (inet_pton(AF_INET, "8.8.8.8", &sa.sin_addr) != 1) { close(fd); return 0; }
    if (connect(fd, (struct sockaddr *)&sa, sizeof sa) < 0) { close(fd); return 0; }
    struct sockaddr_in local;
    socklen_t ll = sizeof local;
    uint32_t ip = 0;
    if (getsockname(fd, (struct sockaddr *)&local, &ll) == 0)
        ip = local.sin_addr.s_addr;
    close(fd);
    return ip;
}

artnet_node_t *artnet_create(void)
{
    artnet_node_t *n = (artnet_node_t *)calloc(1, sizeof *n);
    if (!n) return NULL;
    n->fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (n->fd < 0) { free(n); return NULL; }
    int on = 1;
    setsockopt(n->fd, SOL_SOCKET, SO_BROADCAST, &on, sizeof on);
    setsockopt(n->fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);

    /* Bind the canonical Art-Net port so ArtPoll reaches us; a failed
       bind (another node app holds the port) means send-only. */
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = htonl(INADDR_ANY);
    sa.sin_port = htons(ARTNET_PORT);
    if (bind(n->fd, (struct sockaddr *)&sa, sizeof sa) == 0) {
        n->got_bind = 1;
    } else {
        /* fall back to an ephemeral socket — sends still work */
        sa.sin_port = 0;
        if (bind(n->fd, (struct sockaddr *)&sa, sizeof sa) < 0) {
            close(n->fd); n->fd = -1; free(n); return NULL;
        }
        fprintf(stderr, "artnet: port %d busy — send-only (no ArtPoll replies)\n",
                ARTNET_PORT);
    }
    fcntl(n->fd, F_SETFL, fcntl(n->fd, F_GETFL, 0) | O_NONBLOCK);
    n->my_ip = host_ipv4();
    /* synthetic but stable MAC: derived from the host IP. */
    uint32_t ip = ntohl(n->my_ip);
    n->mac[0] = 0x02;                    /* locally administered */
    n->mac[1] = 0x00;
    n->mac[2] = 0x00;
    n->mac[3] = (uint8_t)(ip >> 24);
    n->mac[4] = (uint8_t)(ip >> 16);
    n->mac[5] = (uint8_t)(ip >> 8);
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
    memset(out, 0, ARTNET_DMX_LEN);
    memcpy(out, "Art-Net", 8);            /* includes the trailing NUL */
    out[8]  = 0x00;                       /* OpDmx 0x5000, low byte first */
    out[9]  = 0x50;
    out[10] = 0x00;                       /* protVer 0x000e */
    out[11] = 0x0e;
    out[12] = seq;
    out[13] = 0;                          /* physical port 0 */
    out[14] = (uint8_t)((subnet << 4) | (uni & 0x0F));
    out[15] = (uint8_t)(net & 0x7F);
    out[16] = 0x02;                       /* length: 2 + 512 channels */
    out[17] = 0x00;
    memcpy(out + 18, dmx, 512);
    return ARTNET_DMX_LEN;
}

int artnet_send(artnet_node_t *node, uint32_t dst_ip, uint16_t port,
                const uint8_t *frame, size_t len)
{
    if (!node || node->fd < 0 || !frame || !len) return -1;
    struct sockaddr_in sa;
    memset(&sa, 0, sizeof sa);
    sa.sin_family = AF_INET;
    sa.sin_addr.s_addr = dst_ip;
    sa.sin_port = htons(port);
    ssize_t r = sendto(node->fd, frame, len, 0,
                       (const struct sockaddr *)&sa, sizeof sa);
    return r == (ssize_t)len ? 0 : -1;
}

/* ── ArtPoll reply ───────────────────────────────────────────────────
   Build + send an ArtPollReply (0x2100) for every ArtPoll/ArtPollReply
   request drained from the socket. Padded-string fields follow the
   Art-Net wire layout. */

#define REPLY_LEN 239   /* Art-Net 3/4 ArtPollReply byte count */

static size_t build_poll_reply(uint8_t *out, const artnet_node_t *n,
                               uint8_t net, uint8_t subnet, uint8_t uni)
{
    memset(out, 0, REPLY_LEN);
    memcpy(out, "Art-Net", 8);
    out[8]  = 0x00;                       /* opcode 0x2100 LE */
    out[9]  = 0x21;
    out[10] = 0x00;                       /* protVer 0x000e */
    out[11] = 0x0e;
    out[12] = 0x00;                       /* net 0 */
    out[13] = 0x00;                       /* subswitch 0 */
    out[14] = 0x00;                       /* OEM hi */
    out[15] = 0x01;                       /* OEM lo */
    out[16] = 0x00;                       /* UbeaVersion */
    out[17] = 0x00;
    out[18] = 0x00;                       /* Status1: 0 = powered, no errors */
    out[19] = 0x00;                       /* EstaManuf hi */
    out[20] = 0x00;                       /* EstaManuf lo */
    put_pad(out + 21, "dmx-engine", 18);  /* ShortName */
    put_pad(out + 39, "dmx-engine Art-Net output node", 64);  /* LongName */
    put_pad(out + 103, "#0003 [0000] OK", 64);               /* NodeReport */
    out[167] = 0x00;                      /* NumPortsHi */
    out[168] = 0x01;                      /* NumPortsLo */
    out[169] = 0x80;                      /* PortTypes[0]: output, DMX */
    out[170] = 0x00;                      /* PortTypes[1..3] */
    out[171] = 0x00; out[172] = 0x00; out[173] = 0x00;
    out[174] = 0x00;                      /* GoodInput[0] */
    out[175] = 0x00;
    out[176] = 0x80;                      /* GoodOutput[0]: data sent */
    out[177] = 0x00;
    out[178] = 0x00;                      /* SwInput[0] */
    out[179] = 0x00;
    out[180] = (uint8_t)((subnet << 4) | (uni & 0x0F));  /* SwOutput[0] */
    out[181] = 0x00;
    /* ACN priority byte 182, ACN data 183..197 — zeros ok */
    /* PortAddr[0] (offset 198): net<<8 | subnet<<4 | uni */
    uint16_t pa = (uint16_t)(((uint16_t)(net & 0x7F) << 8) |
                             ((uint16_t)(subnet & 0x0F) << 4) | (uni & 0x0F));
    out[198] = (uint8_t)(pa >> 8);
    out[199] = (uint8_t)(pa & 0xFF);
    out[200] = 0; out[201] = 0; out[202] = 0; out[203] = 0;
    out[204] = 0; out[205] = 0; out[206] = 0; out[207] = 0;
    out[208] = 0; out[209] = 0; out[210] = 0; out[211] = 0;
    out[212] = 0; out[213] = 0; out[214] = 0; out[215] = 0;
    memcpy(out + 216, n->mac, 6);         /* ThisMac */
    out[222] = 0;                          /* BindIndex */
    out[223] = 0; out[224] = 0;            /* UserSw */
    for (int i = 0; i < 4; i++)            /* BindIp = node IP (32-bit LE) */
        out[225 + i] = (uint8_t)(n->my_ip >> (8 * i));
    /* Filler (229..233) — zeros */
    return REPLY_LEN;
}

int artnet_drain_polls(artnet_node_t *node)
{
    if (!node || node->fd < 0 || !node->got_bind) return 0;
    uint8_t in[1500];
    uint8_t reply[REPLY_LEN];
    int sent = 0;
    for (;;) {
        struct sockaddr_in src;
        socklen_t sl = sizeof src;
        ssize_t n = recvfrom(node->fd, in, sizeof in, MSG_DONTWAIT,
                             (struct sockaddr *)&src, &sl);
        if (n <= 0) break;
        if (n < 10 || memcmp(in, "Art-Net", 8) != 0) continue;
        uint16_t op = (uint16_t)in[8] | ((uint16_t)in[9] << 8);
        if (op != 0x2000 && op != 0x2100) continue;  /* ArtPoll / ArtPollReply */
        /* Advertise port 0:0:0 (the node's default stream). */
        size_t rl = build_poll_reply(reply, node, 0, 0, 0);
        sendto(node->fd, reply, rl, 0, (const struct sockaddr *)&src, sl);
        sent++;
    }
    return sent;
}
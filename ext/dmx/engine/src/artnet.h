#ifndef DMX_ARTNET_H
#define DMX_ARTNET_H

/*
 * artnet.h — Art-Net DMX output transport (the "interface" wire side).
 *
 * Consumes the engine's per-universe post-quantize wire buffers
 * (dmx_show_wire_u8) and transmits them as ArtDmx (0x0050) UDP frames.
 * The interface *configuration* (which engine universe → net/subnet/
 * art-net universe at what destination) lives in the show model
 * (iface_t, dmx_show_internal.h); this module is the byte encoder +
 * socket. It owns no show state on purpose: the server passes it the
 * compiled show each tick, so an interface edit or recompile takes
 * effect on the next frame with no module-level state to invalidate.
 *
 * Wire picture (Art-Net 1 std, protVer 14):
 *
 *   0  "Art-Net\0"          — 8-byte node id
 *   8  opcode 0x0050 LE     — ArtDmx
 *   10 protVer 0x000e       — 14 (Ar2/3/4 family)
 *   12 sequence             — rolling 8-bit, one counter per stream
 *   13 physical port        — 0 (our ports map 1:1 to interfaces)
 *   14 sub-uni (low nibble..)  — (subnet << 4) | universe
 *   15 net                  — 0..127 (7 bits)
 *   16 length 0x0200        * channel count (2 + 512) — see below
 *   18 512 DMX bytes
 *
 * Datagram total = 530 bytes. The length field is the number of
 * channels + 2 (the 2 covers the mode nibbles), so 512 channels →
 * 0x0200.
 *
 * ArtPoll (0x2000) is answered with an ArtPollReply so network tools
 * (Art-Net explorers, MagicQ, QLC+, node tests) discover the node.
 * The module binds UDP port 6454 for that; if the port is taken it
 * silently falls back to an ephemeral socket (send-only).
 */

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ARTNET_PORT      6454
#define ARTNET_DMX_LEN   530   /* 18-byte header + 512 data bytes */
#define ARTNET_MAX_UNI   15    /* addressable universes per net/subnet */
#define ARTNET_BCAST_IP  "2.255.255.255"   /* spec broadcast for TX */

/* Opaque node handle (owns one UDP socket + the rolling sequence). */
typedef struct artnet_node_s artnet_node_t;

/* Parse a dotted IPv4 string into network-order uint32. Returns
   `fallback` when `s` is NULL or not a valid IPv4. */
uint32_t artnet_parse_ip(const char *s, uint32_t fallback);

/* Create the TX socket (SO_BROADCAST). Binds port 6454 to answer
   ArtPoll; if that bind fails (port in use) falls back to an ephemeral
   send-only socket. Returns NULL on socket allocation failure. */
artnet_node_t *artnet_create(void);
void           artnet_destroy(artnet_node_t *node);

/* Build one ArtDmx frame into `out` (must hold ARTNET_DMX_LEN bytes).
   `seq` is the rolling per-stream counter the caller advances.
   `net`/`subnet`/`uni` are the Art-Net address (0..127 / 0..15 / 0..15).
   `dmx` is the 512-byte wire frame. Returns the frame length (530). */
size_t artnet_build_dmx(uint8_t *out, uint8_t seq,
                        uint8_t net, uint8_t subnet, uint8_t uni,
                        const uint8_t dmx[512]);

/* Send a built frame to `dst_ip` (network order) : `port`. Returns 0
   on ok, -1 on send error. */
int artnet_send(artnet_node_t *node, uint32_t dst_ip, uint16_t port,
                const uint8_t *frame, size_t len);

/* Drain the poll socket: answer any pending ArtPoll/ArtPollReply
   requests with an ArtPollReply packet. Call once per loop iteration.
   Returns the number of replies sent. */
int artnet_drain_polls(artnet_node_t *node);

#ifdef __cplusplus
}
#endif

#endif /* DMX_ARTNET_H */
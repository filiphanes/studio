#ifndef DMX_SACN_H
#define DMX_SACN_H

/*
 * sacn.h — sACN (ANSI E1.31-2018) DMX output, the second wire beside
 * artnet.h. A small sender of its own: one UDP socket, a fixed table of
 * streams, no threads and no allocation after init, so it runs the
 * same on a desktop and on lwIP.
 *
 * Per engine tick the caller hands every route's frame to
 * sacn_output_frame() and then calls sacn_output_end(). The sender:
 *   - sends a stream when its data changed, then repeats it on the next
 *     3 ticks, then keeps it alive every 800 ms (E1.31 §6.6.1);
 *   - numbers each stream's packets (one sequence per stream);
 *   - terminates a stream (3 packets with Stream_Terminated) when a
 *     tick ends without its frame, and every stream at deinit;
 *   - announces the streams it sends on 239.255.250.214 every 10 s
 *     (universe discovery, §8).
 *
 * Addressing (OSC_PROTOCOL.md §6.5b): one interface row routes ONE
 * engine universe to the E1.31 universe numbered by the same Art-Net
 * triple used for ArtDmx — uni = net*256 + subnet*16 + art_uni + 1 —
 * so both protocols address the same stream from one row. A row whose
 * host is empty or the Art-Net broadcast default multicasts to
 * 239.255.<hi>.<lo>; any other host is sent unicast. Always UDP port
 * 5568 (the interface's `port` leaf is Art-Net's).
 */

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SACN_PORT        5568
#define SACN_DATA_LEN    638   /* a full-universe data packet */
#define SACN_MAX_STREAMS 32    /* one per interface row at most */

/* One resolved output route: from an enabled interface row with
   protocol "sacn" or "both". */
typedef struct {
    uint16_t e131_uni;  /* destination universe: net*256+subnet*16+uni+1 */
    int      unicast;   /* 0 = multicast 239.255.<hi>.<lo>, else host */
    char     host[46];  /* dotted IPv4 for unicast ("" otherwise)      */
} sacn_route_t;

/* Art-Net address triple → E1.31 universe (net 0..127, subnet/uni
   0..15 → 1..32768). */
uint16_t sacn_uni_from_artnet(uint8_t net, uint8_t subnet, uint8_t uni);

/* Encode one data packet into out[SACN_DATA_LEN]; returns its length.
   options: 0, or 0x40 for Stream_Terminated. */
size_t sacn_build_data(uint8_t *out, const uint8_t cid[16], const char *source,
                       uint8_t priority, uint8_t seq, uint8_t options,
                       uint16_t universe, const uint8_t dmx[512]);

/* Encode a universe discovery packet (page 0 of 0) listing `unis`
   (sorted here, at most 512); returns its length. out must hold
   120 + 2*n bytes. */
size_t sacn_build_discovery(uint8_t *out, const uint8_t cid[16], const char *source,
                            uint16_t *unis, int n);

/* Open the socket; cid is the source's component id. 0 ok, -1 failed. */
int  sacn_output_init(const uint8_t cid[16]);
/* Terminate every stream and close the socket. */
void sacn_output_deinit(void);

/* This tick's frame for one route. Returns 1 if a packet was sent,
   0 if not due, -1 on error (no socket, bad host, table full). */
int  sacn_output_frame(const sacn_route_t *route, const uint8_t dmx[512]);
/* End the tick: terminate streams that got no frame, send discovery
   when due. */
void sacn_output_end(void);

#ifdef __cplusplus
}
#endif

#endif /* DMX_SACN_H */

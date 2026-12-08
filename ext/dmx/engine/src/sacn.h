#ifndef DMX_SACN_H
#define DMX_SACN_H

/*
 * sacn.h — sACN (ANSI E1.31) DMX output transport, the second
 * "interface wire side" beside artnet.h.
 *
 * This is a THIN ADAPTER over the vendored ETCLabs/sACN library
 * (server/deps/sacn + server/deps/etcpal — see
 * server/deps/VENDOR_SACN.md). The library owns everything on the
 * wire: packet encoding, per-universe sequence numbers, keep-alive
 * resends, priority, and the spec-required termination packets when a
 * universe goes away. The adapter owns the show-model discipline the
 * rest of the transports follow:
 *
 *   - stateless per tick: the caller (server.c) passes the CURRENT
 *     interface rows + engine wire buffers every frame; nothing here
 *     caches model state beyond what the library must keep.
 *   - manual pump: the source is created with
 *     `manually_process_source`, so packets only leave this process
 *     inside sacn_output_tick() — no hidden send threads racing the
 *     44 Hz engine loop.
 *   - config drift = rebuild: registrations are diffed per tick via a
 *     canonical key; any interface add/remove/readdress tears the
 *     source down and recreates it (which is also exactly how
 *     termination packets are supposed to be emitted). Level data
 *     never triggers a rebuild.
 *
 * Addressing (OSC_PROTOCOL.md §6.5b): one interface row routes ONE
 * engine universe to an E1.31 stream numbered by the same Art-Net
 * triple used for ArtDmx — uni = net*256 + subnet*16 + art_uni + 1 —
 * so both protocols address identical streams from one row. Rows whose
 * host is empty or the Art-Net broadcast default multicast to
 * 239.255.<hi>.<lo>; any other host sends unicast. The library always
 * uses UDP port 5568 (the interface's `port` leaf remains Art-Net's).
 */

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SACN_PORT 5568 /* the port the library transmits on (E1.31) */

/* One resolved output route for a tick: derived from an enabled
   interface row with protocol "sacn" or "both". */
typedef struct {
    uint16_t e131_uni;  /* destination stream: net*256+subnet*16+uni+1 */
    int      unicast;   /* 0 = multicast 239.255.<hi>.<lo>, else host */
    char     host[46];  /* dotted IPv4 for unicast ("" otherwise)      */
} sacn_route_t;

/* Art-Net address triple → E1.31 universe number (the industry
   standard interop mapping, so both protocols address the same stream
   from one interface row). net 0..127, subnet/uni 0..15 → 1..32768. */
uint16_t sacn_uni_from_artnet(uint8_t net, uint8_t subnet, uint8_t uni);

/* Bring up the library and create the source ("dmx-engine", stable
   CID). Safe to call once at boot; returns 0 ok / -1 failed. */
int  sacn_output_init(void);
void sacn_output_deinit(void);

/* One engine tick: sync universe registrations to `routes` (rebuilds
   the source when the set changed), copy each route's 512-byte wire
   frame into the library (`frames[i]` belongs to `routes[i]`), then
   run the send pump. Returns the number of universes the library
   transmitted (<0 on library error), or -2 if not initialized. */
int sacn_output_tick(const sacn_route_t *routes, int n_routes,
                     const uint8_t *const *frames);

#ifdef __cplusplus
}
#endif

#endif /* DMX_SACN_H */

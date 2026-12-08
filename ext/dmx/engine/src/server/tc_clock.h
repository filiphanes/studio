#ifndef DMX_SERVER_TC_CLOCK_H
#define DMX_SERVER_TC_CLOCK_H

/*
 * tc_clock — the timecode clock (todo/04): one show-wide SMPTE-style
 * clock that cuelists can be armed to. The server evaluates due cues
 * each tick and fires them through the SAME code path as a
 * /cuelist/{id}/current write, so clients (and the wasm mirror) stay
 * in sync from state alone.
 *
 * Sources (todo/04, in order of practicality):
 *   TC_SRC_OFF     clock idle — holds position, ignores inputs
 *   TC_SRC_MTC     MIDI Time Code quarter frames wrapped in our OSC
 *                  space (one /timecode/qf write per quarter frame —
 *                  any MTC→OSC bridge works; QLab/Reaper ship MTC).
 *                  Frame assembly + rate detect (24/25/30) + jam guard.
 *   TC_SRC_MANUAL  free-run clock at the set fps — start/stop via the
 *                  running flag. Drives the demo show hands-off and
 *                  lets tests script a timeline deterministically.
 * (Native audio-line LTC decode stays behind the same interface later;
 *  an external LTC→OSC decoder can drive /timecode/{h,m,s,f} today.)
 *
 * Jam guard: a position jump > TC_JAM_SEC while the clock is live is a
 * RE-JAM — the new position is adopted and the scheduler resets its
 * cursors (join-in-progress: cues in the skipped range are NOT fired
 * as a backlog). Jumps within the window follow smoothly.
 *
 * Hold-last-state: when the MTC stream stops (no frames for
 * TC_MTC_HOLD_US) the clock freezes at its last position — playback
 * holds, nothing more fires. Manual mode holds on running = false.
 *
 * Wall time is passed IN (monotonic µs, e.g. mg_millis()*1000) — the
 * module has no clock of its own and is trivially unit-testable.
 */

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    TC_SRC_OFF = 0,
    TC_SRC_MTC = 1,
    TC_SRC_MANUAL = 2
} tc_source_t;

/* Re-jam window: position jumps larger than this are discontinuities
   (adopt + reset schedulers), smaller ones smooth follows. */
#define TC_JAM_SEC      1.0
/* MTC stream considered stopped after this long without a frame. */
#define TC_MTC_HOLD_US  500000
/* Interpolation runs at most this far past the last MTC frame before
   the clock holds (protects against a dead stream drifting away). */
#define TC_MTC_LEAD_US  250000

typedef struct {
    tc_source_t source;
    int      running;        /* manual: 1 = advance; mtc: stream liveness (derived) */
    double   pos;            /* clock position, seconds */
    float    fps;            /* frames per second (mtc: detected; else operator-set) */
    int64_t  now_us;         /* last step's wall time (anchor for interpolation) */
    int64_t  sync_us;        /* wall time `pos` was last (re)anchored at */
    int      jam;            /* 1 = discontinuity since the last scheduler sweep
                                 (the scheduler clears it after resetting cursors) */
    int      started;        /* mtc: at least one frame assembled since arm */
    /* MTC quarter-frame assembly: 8 quarter frames build one SMPTE
       address. qf_seen[i] marks the quarter of the current cycle. */
    uint8_t  qf_val[8];
    uint8_t  qf_seen;
    uint8_t  qf_rate;        /* detected rate code (0=24 1=25 2=30df 3=30ndf) */
    int      qf_frames;      /* total assembled frames (diagnostics) */
} tc_clock_t;

void    tc_clock_init(tc_clock_t *c);

/* One engine tick: advance/interpolate the clock to `now_us`. Sets the
   jam flag on discontinuity (consumed by the scheduler). */
void    tc_clock_step(tc_clock_t *c, int64_t now_us);

/* Feed one MTC quarter frame (the full MTC data byte: high nibble =
   quarter index 0..7, low nibble = value — exactly the byte of a MIDI
   0xF1 quarter-frame message). Completing quarter 7 assembles the
   frame: position + rate adopt (jam-guarded). Returns 1 when a full
   frame was assembled. Auto-arms: the first quarter switches an OFF
   clock to MTC. */
int     tc_qf(tc_clock_t *c, uint8_t byte, int64_t now_us);

/* Absolute seek from an external decoder (LTC bridge): adopt
   h:m:s:f (+ fps < 0 = keep current). Jam-guarded like tc_qf. */
void    tc_set_hmsf(tc_clock_t *c, int h, int m, int s, int f, float fps,
                    int64_t now_us);

/* Position readback (interpolated). */
double  tc_pos(const tc_clock_t *c);
/* The displayed SMPTE frame index (floor(pos*fps)) — push dedupe. */
int64_t tc_frame(const tc_clock_t *c);
/* Stream liveness: manual = running flag; mtc = frames seen and the
   stream not stalled past TC_MTC_HOLD_US; off = 0. */
int     tc_is_running(const tc_clock_t *c, int64_t now_us);

/* Compose h/m/s/f from a position (the /timecode/{h,m,s,f} leaves). */
void    tc_hmsf(double pos, float fps, int *h, int *m, int *s, int *f);

#ifdef __cplusplus
}
#endif

#endif /* DMX_SERVER_TC_CLOCK_H */

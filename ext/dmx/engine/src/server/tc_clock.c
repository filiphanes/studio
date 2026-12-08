/* tc_clock.c — the timecode clock (see tc_clock.h for the design). */
#include "tc_clock.h"

#include <math.h>
#include <string.h>

void tc_clock_init(tc_clock_t *c)
{
    memset(c, 0, sizeof *c);
    c->source = TC_SRC_OFF;
    c->fps = 30.0f;
}

static double pos_of(int h, int m, int s, int f, float fps)
{
    if (fps <= 0) fps = 30;
    return (double)(h * 3600 + m * 60 + s) + (double)f / (double)fps;
}

void tc_hmsf(double pos, float fps, int *h, int *m, int *s, int *f)
{
    if (pos < 0) pos = 0;
    if (fps <= 0) fps = 30;
    int64_t tot = (int64_t)pos;
    int64_t frames = (int64_t)((pos - (double)tot) * (double)fps + 0.5);
    /* rounding the frame may reach exactly 1 s — carry it */
    if ((uint64_t)frames >= (uint64_t)(fps + 0.5f)) { tot += 1; frames = 0; }
    if (h) *h = (int)(tot / 3600);
    if (m) *m = (int)((tot / 60) % 60);
    if (s) *s = (int)(tot % 60);
    if (f) *f = (int)frames;
}

/* Adopt `new_pos` with the jam guard: a jump beyond the window is a
   re-jam (adopt + flag), otherwise a smooth follow. */
static void adopt(tc_clock_t *c, double new_pos, int64_t now_us)
{
    double d = new_pos - c->pos;
    if (d < 0) d = -d;
    if (!c->started || d > TC_JAM_SEC) c->jam = 1;
    c->pos = new_pos;
    c->sync_us = now_us;
    c->started = 1;
}

int tc_qf(tc_clock_t *c, uint8_t byte, int64_t now_us)
{
    if (!c) return 0;
    /* auto-arm: a quarter frame arriving while OFF switches to MTC */
    if (c->source == TC_SRC_OFF) c->source = TC_SRC_MTC;
    int idx = (byte >> 4) & 0x07;
    uint8_t val = byte & 0x0F;
    /* A repeated quarter index means the sender restarted the cycle —
       drop the partial frame and begin a new one. */
    if (c->qf_seen & (uint8_t)(1u << idx)) {
        c->qf_seen = 0;
        memset(c->qf_val, 0, sizeof c->qf_val);
    }
    c->qf_val[idx] = val;
    c->qf_seen |= (uint8_t)(1u << idx);

    if (c->qf_seen != 0xFF) return 0;

    /* full frame assembled — standard MTC layout:
       QF0/1 frame, QF2/3 seconds, QF4/5 minutes, QF6 hours low,
       QF7 bits 0-1 hours high + bits 2-3 frame-rate code
       (0 = 24, 1 = 25, 2 = 30df, 3 = 30ndfp). */
    static const float rate_fps[4] = { 24.0f, 25.0f, 30.0f, 30.0f };
    c->qf_rate = (uint8_t)((c->qf_val[7] >> 2) & 0x03);
    c->fps = rate_fps[c->qf_rate];     /* 30df counted linearly in v1 */
    int fr  = c->qf_val[0] | (c->qf_val[1] << 4);
    int sec = c->qf_val[2] | (c->qf_val[3] << 4);
    int min = c->qf_val[4] | (c->qf_val[5] << 4);
    int hr  = (c->qf_val[6] & 0x0F) | ((c->qf_val[7] & 0x03) << 4);
    c->running = 1;
    c->qf_frames++;
    c->qf_seen = 0;
    memset(c->qf_val, 0, sizeof c->qf_val);
    adopt(c, pos_of(hr, min, sec, fr, c->fps), now_us);
    return 1;
}

void tc_set_hmsf(tc_clock_t *c, int h, int m, int s, int f, float fps,
                 int64_t now_us)
{
    if (!c) return;
    if (fps > 0) {
        c->fps = fps;
        if (c->source == TC_SRC_OFF) c->source = TC_SRC_MANUAL;
    }
    adopt(c, pos_of(h, m, s, f, c->fps), now_us);
}

/* Interpolated position: between MTC frames the clock runs at one
   second per second (the frame rate belongs to the ADDRESS assembly,
   not to the passage of time), clamped to a short lead so a dead
   stream holds instead of drifting; manual advances wall-time too but
   only while running. */
double tc_pos(const tc_clock_t *c)
{
    if (!c || c->source == TC_SRC_OFF) return c ? c->pos : 0.0;
    if (c->source == TC_SRC_MTC && c->started) {
        double dt = (double)(c->now_us - c->sync_us) / 1e6;
        if (dt < 0) dt = 0;
        const double lead = (double)TC_MTC_LEAD_US / 1e6;
        if (dt > lead) dt = lead;
        return c->pos + dt;
    }
    return c->pos;
}

int64_t tc_frame(const tc_clock_t *c)
{
    if (!c) return 0;
    double p = tc_pos(c);
    if (p < 0) p = 0;
    return (int64_t)(p * (double)c->fps + 0.5);
}

int tc_is_running(const tc_clock_t *c, int64_t now_us)
{
    if (!c || c->source == TC_SRC_OFF) return 0;
    if (c->source == TC_SRC_MANUAL) return c->running;
    /* mtc: live only while frames keep arriving */
    return c->running && c->started &&
           (now_us - c->sync_us) <= TC_MTC_HOLD_US;
}

void tc_clock_step(tc_clock_t *c, int64_t now_us)
{
    if (!c) return;
    if (now_us > c->now_us) {
        /* manual free-run advances wall time from the later of the last
           step and the position's sync anchor (a seek made "now") */
        if (c->source == TC_SRC_MANUAL && c->running) {
            int64_t from = c->now_us > c->sync_us ? c->now_us : c->sync_us;
            if (from > 0) c->pos += (double)(now_us - from) / 1e6;
        }
    }
    if (!c->now_us) c->sync_us = now_us;   /* first step anchors interpolation */
    c->now_us = now_us;
}

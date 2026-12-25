/* tree_enums.c — enum ↔ string tables (the lowercase strings of the KV records). */
#include "tree_priv.h"

const char *blend_str(dmx_blend_t b)
{
    switch (b) {
    case DMX_BLEND_LTP:  return "ltp";
    case DMX_BLEND_HTP:  return "htp";
    case DMX_BLEND_MIN:  return "min";
    case DMX_BLEND_MULT: return "mult";
    }
    return "htp";
}
int blend_parse(const char *s, dmx_blend_t *out)
{
    if      (!strcmp(s, "ltp"))  *out = DMX_BLEND_LTP;
    else if (!strcmp(s, "htp"))  *out = DMX_BLEND_HTP;
    else if (!strcmp(s, "min"))  *out = DMX_BLEND_MIN;
    else if (!strcmp(s, "mult")) *out = DMX_BLEND_MULT;
    else return -1;
    return 0;
}
const char *clmode_str(dmx_cl_mode_t m)
{
    switch (m) {
    case DMX_CL_NORMAL:   return "normal";
    case DMX_CL_CHASER:   return "chaser";
    case DMX_CL_SOLO:     return "solo";
    case DMX_CL_OVERRIDE: return "override";
    }
    return "normal";
}
int clmode_parse(const char *s, dmx_cl_mode_t *out)
{
    if      (!strcmp(s, "normal"))   *out = DMX_CL_NORMAL;
    else if (!strcmp(s, "chaser"))   *out = DMX_CL_CHASER;
    else if (!strcmp(s, "solo"))     *out = DMX_CL_SOLO;
    else if (!strcmp(s, "override")) *out = DMX_CL_OVERRIDE;
    else return -1;
    return 0;
}
const char *track_str(dmx_track_t t)
{
    switch (t) {
    case DMX_TRACK_NONE:    return "none";
    case DMX_TRACK_CUELIST: return "cuelist";
    case DMX_TRACK_CALL:    return "call";
    }
    return "none";
}
int track_parse(const char *s, dmx_track_t *out)
{
    if      (!strcmp(s, "none"))    *out = DMX_TRACK_NONE;
    else if (!strcmp(s, "cuelist")) *out = DMX_TRACK_CUELIST;
    else if (!strcmp(s, "call"))    *out = DMX_TRACK_CALL;
    else return -1;
    return 0;
}
const char *res_str(dmx_res_t r)
{ return r == DMX_RES_16BIT ? "16bit" : "8bit"; }
int res_parse(const char *s, dmx_res_t *out)
{
    if      (!strcmp(s, "8bit"))  *out = DMX_RES_8BIT;
    else if (!strcmp(s, "16bit")) *out = DMX_RES_16BIT;
    else return -1;
    return 0;
}
const char *effmode_str(dmx_eff_mode_t m)
{
    switch (m) {
    case DMX_EFF_RELATIVE:  return "relative";
    case DMX_EFF_ABSOLUTE:  return "absolute";
    case DMX_EFF_ATTRACTED: return "attracted";
    case DMX_EFF_SCALE:     return "scale";
    }
    return "relative";
}
int effmode_parse(const char *s, dmx_eff_mode_t *out)
{
    if      (!strcmp(s, "relative"))  *out = DMX_EFF_RELATIVE;
    else if (!strcmp(s, "absolute"))  *out = DMX_EFF_ABSOLUTE;
    else if (!strcmp(s, "attracted")) *out = DMX_EFF_ATTRACTED;
    else if (!strcmp(s, "scale"))     *out = DMX_EFF_SCALE;
    else return -1;
    return 0;
}
const char *effdir_str(dmx_eff_dir_t d)
{
    switch (d) {
    case DMX_EFF_FORWARD:  return "forward";
    case DMX_EFF_BACKWARD: return "backward";
    case DMX_EFF_BOUNCE:   return "bounce";
    case DMX_EFF_STILL:    return "still";
    }
    return "forward";
}
int effdir_parse(const char *s, dmx_eff_dir_t *out)
{
    if      (!strcmp(s, "forward"))  *out = DMX_EFF_FORWARD;
    else if (!strcmp(s, "backward")) *out = DMX_EFF_BACKWARD;
    else if (!strcmp(s, "bounce"))   *out = DMX_EFF_BOUNCE;
    else if (!strcmp(s, "still"))    *out = DMX_EFF_STILL;
    else return -1;
    return 0;
}
int effcolor_parse(const char *s, dmx_eff_color_t *out)
{
    if      (!strcmp(s, "none"))  *out = DMX_EFF_NO_COLOR;
    else if (!strcmp(s, "red"))   *out = DMX_EFF_RED;
    else if (!strcmp(s, "green")) *out = DMX_EFF_GREEN;
    else if (!strcmp(s, "blue"))  *out = DMX_EFF_BLUE;
    else if (!strcmp(s, "white")) *out = DMX_EFF_WHITE;
    else if (!strcmp(s, "level")) *out = DMX_EFF_LEVEL;
    else return -1;
    return 0;
}
const char *curve_str(uint8_t c)
{
    switch (c) {
    case DMXE_CURVE_SMOOTH:    return "smooth";
    case DMXE_CURVE_SINE:      return "sine";
    case DMXE_CURVE_TRIANGLE:  return "triangle";
    case DMXE_CURVE_RAMP:      return "ramp";
    case DMXE_CURVE_SQUARE:    return "square";
    case DMXE_CURVE_COSINE:    return "cosine";
    case DMXE_CURVE_RAMP_DOWN: return "ramp-down";
    case DMXE_CURVE_BOUNCE:    return "bounce";
    case DMXE_CURVE_RANDOM:    return "random";
    case DMXE_CURVE_NOISE:     return "noise";
    case DMXE_CURVE_SQUARE_PWM: return "square-pwm";
    }
    return "sine";
}
int curve_parse(const char *s, uint8_t *out)
{
    if      (!strcmp(s, "smooth"))   *out = DMXE_CURVE_SMOOTH;
    else if (!strcmp(s, "sine"))     *out = DMXE_CURVE_SINE;
    else if (!strcmp(s, "triangle")) *out = DMXE_CURVE_TRIANGLE;
    else if (!strcmp(s, "ramp"))     *out = DMXE_CURVE_RAMP;
    else if (!strcmp(s, "square"))   *out = DMXE_CURVE_SQUARE;
    else if (!strcmp(s, "cosine"))   *out = DMXE_CURVE_COSINE;
    else if (!strcmp(s, "ramp-down")) *out = DMXE_CURVE_RAMP_DOWN;
    else if (!strcmp(s, "bounce"))   *out = DMXE_CURVE_BOUNCE;
    else if (!strcmp(s, "random"))   *out = DMXE_CURVE_RANDOM;
    else if (!strcmp(s, "noise"))    *out = DMXE_CURVE_NOISE;
    else if (!strcmp(s, "square-pwm")) *out = DMXE_CURVE_SQUARE_PWM;
    else return -1;
    return 0;
}
const char *sel_str(dmx_sel_target_t t)
{ return t == DMX_SEL_GROUP ? "group" : "fixture"; }
int sel_parse(const char *s, dmx_sel_target_t *out)
{
    if      (!strcmp(s, "fixture")) *out = DMX_SEL_FIXTURE;
    else if (!strcmp(s, "group"))   *out = DMX_SEL_GROUP;
    else return -1;
    return 0;
}
const char *scope_str(dmx_preset_scope_t p)
{
    switch (p) {
    case DMX_PRESET_SUBFIXTURE:    return "subfixture";
    case DMX_PRESET_FIXTURE_TYPE:  return "fixture-type";
    case DMX_PRESET_SAME_CHANNELS: return "same-channels";
    }
    return "subfixture";
}
int scope_parse(const char *s, dmx_preset_scope_t *out)
{
    if      (!strcmp(s, "subfixture"))    *out = DMX_PRESET_SUBFIXTURE;
    else if (!strcmp(s, "fixture-type"))  *out = DMX_PRESET_FIXTURE_TYPE;
    else if (!strcmp(s, "same-channels")) *out = DMX_PRESET_SAME_CHANNELS;
    else return -1;
    return 0;
}


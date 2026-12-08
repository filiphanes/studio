/* golden_show — see golden_show.h. Bodies moved verbatim from
 * json_tool.c when the OSC address-space goldens (test_osc) joined the
 * JSON goldens (test_json) on the same deterministic world. */

#include "golden_show.h"

#include <stdio.h>

dmx_show_t *golden_show_create(void)
{
    dmx_show_t *s = dmx_show_create();

    /* families + channel types */
    dmx_show_add_family(s, 1, "Dimmers", DMX_BLEND_HTP, 1);
    dmx_show_add_family(s, 2, "Color", DMX_BLEND_LTP, 0);
    dmx_show_add_family(s, 3, "Position", DMX_BLEND_LTP, 0);
    dmx_show_add_channel_type(s, 1, 1, "intensity", DMX_BLEND_HTP, 1, 0.0f);
    dmx_show_add_channel_type(s, 2, 2, "red", DMX_BLEND_LTP, 0, 0.0f);
    dmx_show_add_channel_type(s, 3, 2, "green", DMX_BLEND_LTP, 0, 0.0f);
    dmx_show_add_channel_type(s, 4, 2, "blue", DMX_BLEND_LTP, 0, 0.0f);
    dmx_show_add_channel_type(s, 5, 3, "pan", DMX_BLEND_LTP, 0, 0.5f);
    dmx_show_add_channel_type(s, 6, 3, "tilt", DMX_BLEND_LTP, 0, 0.5f);

    /* fixture types: an RGB spot (incl. 16-bit pan) + a dimmer */
    dmx_show_add_fixture_type(s, 1, "RGB Spot \"X\"");   /* quotes: escaping */
    dmx_show_ft_set_image(s, 1, "/media/rgb-spot-x.png");
    dmx_show_ft_add_gobo(s, 1, "Open", "");
    dmx_show_ft_add_gobo(s, 1, "Breakup \"7\"", "/media/rgb-spot-x-Gobo1-Breakup.png");
    dmx_show_ft_add_channel(s, 1, 1, 0, 1, DMX_RES_8BIT, 0, 0, 0.0f);
    dmx_show_ft_add_channel(s, 1, 2, 0, 2, DMX_RES_8BIT, 0, 0, 0.0f);
    dmx_show_ft_add_channel(s, 1, 3, 0, 3, DMX_RES_8BIT, 0, 0, 0.0f);
    dmx_show_ft_add_channel(s, 1, 4, 0, 4, DMX_RES_8BIT, 0, 0, 0.0f);
    dmx_show_ft_add_channel(s, 1, 5, 0, 5, DMX_RES_16BIT, 0, 0, 0.5f);
    dmx_show_ft_add_channel(s, 1, 6, 0, 7, DMX_RES_8BIT, 1, 0, 0.5f);
    dmx_show_add_fixture_type(s, 2, "Dimmer — 1ch");     /* UTF-8: pass-through */
    dmx_show_ft_add_channel(s, 2, 1, 0, 1, DMX_RES_8BIT, 0, 0, 0.0f);

    /* fixtures across two universes */
    for (int i = 1; i <= 8; i++) {
        char name[64];
        snprintf(name, sizeof name, "%d - Spot \\%d", i, i);  /* backslash: escaping */
        dmx_show_add_fixture(s, (dmx_id_t)i, name, 1, 1, (dmx_id_t)(1 + (i - 1) * 7));
    }
    for (int i = 1; i <= 4; i++) {
        char name[64];
        snprintf(name, sizeof name, "%d - Dimmer %d", 8 + i, i);
        dmx_show_add_fixture(s, (dmx_id_t)(8 + i), name, 2, 2, (dmx_id_t)i);
    }

    /* groups: thru, minus-line, group-of-groups */
    dmx_show_add_group(s, 1, "All");
    dmx_show_group_add_line(s, 1, 1, DMX_SEL_FIXTURE, 1, 1, 12);
    dmx_show_add_group(s, 2, "Spots odd");
    dmx_show_group_add_line(s, 2, 1, DMX_SEL_FIXTURE, 1, 1, 8);
    dmx_show_group_add_line(s, 2, 0, DMX_SEL_FIXTURE, 2, 1, 2);   /* remove evens */
    dmx_show_add_group(s, 3, "Everything");
    dmx_show_group_add_line(s, 3, 1, DMX_SEL_GROUP, 1, 0, 1);
    dmx_show_group_add_line(s, 3, 1, DMX_SEL_GROUP, 2, 0, 2);

    /* presets with fractional values */
    dmx_show_add_preset(s, 1, "Red", DMX_PRESET_SUBFIXTURE);
    dmx_show_preset_add_value(s, 1, 1, 0, 2, 1.0f);
    dmx_show_preset_add_value(s, 1, 2, 0, 2, 0.3333f);
    dmx_show_preset_add_value(s, 1, 3, 0, 3, 0.25f);
    dmx_show_add_preset(s, 2, "Warm white", DMX_PRESET_SAME_CHANNELS);
    dmx_show_preset_add_value(s, 2, 1, 0, 1, 0.8f);

    /* cuelists + cues (fractional cue ids, negative = transparent entry) */
    dmx_show_add_cuelist(s, 1, "Main", DMX_CL_NORMAL, DMX_TRACK_NONE, 1.0f, 1.0f);
    dmx_show_cuelist_add_cue(s, 1, 1.0f, "Cue 1 — full", 0.5f, 0.0f, 0.0f);
    dmx_show_cue_set(s, 1, 1.0f, 1, 0, 1, 1.0f);
    dmx_show_cue_set(s, 1, 1.0f, 2, 0, 1, 0.5f);
    dmx_show_cuelist_add_cue(s, 1, 1.5f, "Cue 1.5 — color", 2.0f, 0.25f, 3.0f);
    dmx_show_cue_set(s, 1, 1.5f, 1, 0, 2, 1.0f);
    dmx_show_cue_set(s, 1, 1.5f, 1, 0, 3, 0.0f);
    dmx_show_cue_set(s, 1, 1.5f, 1, 0, 5, 0.75f);
    dmx_show_cuelist_add_cue(s, 1, 2.0f, "Cue 2 — release", 1.0f, 0.0f, 0.0f);
    dmx_show_cue_set(s, 1, 2.0f, 3, 0, 1, -1.0f);   /* transparent */
    dmx_show_add_cuelist(s, 2, "Chase", DMX_CL_CHASER, DMX_TRACK_CUELIST, 0.2f, 0.1f);
    dmx_show_cuelist_add_cue(s, 2, 1.0f, "Step 1", 0.1f, 0.0f, 0.0f);
    dmx_show_cue_set(s, 2, 1.0f, 9, 0, 1, 1.0f);
    dmx_show_cuelist_add_cue(s, 2, 2.0f, "Step 2", 0.1f, 0.0f, 0.0f);
    dmx_show_cue_set(s, 2, 2.0f, 10, 0, 1, 1.0f);

    /* effects with rows */
    dmx_show_add_speedmaster(s, 1, "Main", 120.0f);   /* 120 bpm = 2 Hz */
    dmx_show_add_effect(s, 1, "Wave", 0.5f, 1.0f);
    dmx_effect_row_desc_t row = { 1, DMXE_CURVE_SINE, 0.5f, 1.0f, 0.8f,
                                  DMX_EFF_RELATIVE, DMX_EFF_FORWARD,
                                  0.0f, 0.0f, 0.5f, 0 };
    dmx_show_effect_add_row(s, 1, 1, &row, 2, 1, 0.25f);
    dmx_effect_row_desc_t row2 = { 5, DMXE_CURVE_TRIANGLE, 0.5f, 0.5f, 0.3f,
                                   DMX_EFF_ABSOLUTE, DMX_EFF_BOUNCE,
                                   0.0f, 0.0f, 0.5f, 0 };
    dmx_show_effect_add_row(s, 1, 2, &row2, 1, 2, 0.5f);
    dmx_show_add_effect(s, 2, "Color cycle", 1.0f, 0.5f);
    dmx_effect_row_desc_t row3 = { 2, DMXE_CURVE_RAMP, 0.0f, 2.0f, 1.0f,
                                   DMX_EFF_RELATIVE, DMX_EFF_BACKWARD,
                                   0.0f, 0.0f, 0.5f, 1 };   /* bound: 120 bpm = 2 Hz */
    dmx_show_effect_add_row(s, 2, 1, &row3, 1, 1, 0.0f);

    /* interfaces */
    dmx_show_interface_add(s, 1, "Main bcast", "artnet", "2.255.255.255",
                           6454, 0, 0, 0, 1);
    dmx_show_interface_add(s, 2, "Node 2", "artnet", "192.168.1.20",
                           6454, 0, 1, 3, 2);
    return s;
}

void golden_show_drive(dmx_show_t *s, dmx_show_engine_t *se)
{
    /* deterministic drive: fixed deltas, fixed ops (keep in sync with
     * json_tool dump / osc_tool dump — both goldens describe THIS run). */
    for (int i = 0; i < 5; i++) dmx_show_tick(se, GOLDEN_TICK_US);
    dmx_show_grand_master(se, 0.75f);
    dmx_show_cuelist_goto(se, 1, 1.0f);
    for (int i = 0; i < 10; i++) dmx_show_tick(se, GOLDEN_TICK_US);
    dmx_show_cuelist_level(se, 1, 0.8f);
    dmx_show_effect_size(se, 1, 0.5f);
    for (int i = 0; i < 7; i++) dmx_show_tick(se, GOLDEN_TICK_US);
    dmx_show_programmer_set(s, 4, 0, 1, 0.6f, 0);
    dmx_show_programmer_set(s, 4, 0, 5, 0.42f, 0);
    dmx_show_apply_programmer(se);
    dmx_show_tick(se, GOLDEN_TICK_US);
}

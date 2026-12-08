#ifndef DMX_SERVER_GOLDEN_SHOW_H
#define DMX_SERVER_GOLDEN_SHOW_H

/*
 * golden_show — the ONE deterministic rich show shared by every golden
 * regression (todo/15 JSON goldens, todo/16 OSC address-space goldens).
 *
 * golden_show_create() builds the same model json_tool has always dumped:
 * families/channel types, two fixture types (incl. quotes/backslash/UTF-8
 * names for writer-escaping coverage), 12 fixtures across two universes,
 * thru/minus/group-of-groups selection lines, presets with fractional
 * values, normal+chaser cuelists with fractional cue ids and transparent
 * entries, effects with rows, and two ArtNet interfaces.
 *
 * golden_show_drive() advances the engine with FIXED tick deltas and a
 * fixed op sequence (grand master, cuelist goto/level, effect size,
 * programmer sets) so runtime state is bit-deterministic across runs.
 *
 * Both tools MUST go through these helpers — diverging shows would make
 * the JSON and OSC goldens describe different worlds.
 */

#include "../dmx_show.h"

#define GOLDEN_TICK_US 22727u   /* ~44 Hz */

dmx_show_t *golden_show_create(void);   /* model only, not compiled */
void        golden_show_drive(dmx_show_t *s, dmx_show_engine_t *se);

#endif /* DMX_SERVER_GOLDEN_SHOW_H */

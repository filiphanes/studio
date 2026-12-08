/* show_json.c — operator-console JSON documents (server layer).
 *
 * Serializing the show model + live engine state for the browser is the
 * server's concern, NOT the model's: c/dmx_show.c owns storage, compile
 * and live controls only. The writers here read the model through the
 * public API + the shared storage header (dmx_show_internal.h), and the
 * live engine state through the runtime snapshot
 * (dmx_show_runtime_capture): the snap struct is the model's readback
 * contract, this file just formats it.
 *
 * Documents are built on the vendored yyjson mutable API
 * (deps/yyjson.{c,h}, MIT) and serialized with yyjson_mut_write —
 * no hand-rolled escaping or printf formatting left here.
 *
 * Field names + enum casing MUST match what the console consumes:
 *   webapp/mirror.js   build()/structuralKey() map BLEND/CLMODE/TRACK/
 *                      EFFMODE/EFFDIR over the *Capitalized* strings,
 *                      res "16bit"/"8bit", group lines "Fixture"/"Group",
 *   webapp/panels     read id/name/values/scope/... for display.
 */

#include "show_json.h"
#include "dmx_show_internal.h"
#include "deps/yyjson.h"
#include "json_num.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ── number policy ────────────────────────────────────────────────────
   Floats are emitted through printf("%.6g") semantics (via fmt_g raw
   tokens): 6 significant digits cleanly cover 16-bit DMX resolution
   (~1.5e-5 relative step) while stripping f32→double noise
   (0.7f prints "0.7", not 0.699999988079071). Digits are stable across
   writer versions, so documents stay diffable. */
static void o_f4g(yyjson_mut_doc *d, yyjson_mut_val *o, const char *k, float v)
{
    char b[32];
    fmt_g(b, sizeof b, (double)v, 6);
    yyjson_mut_obj_add(o, yyjson_mut_str(d, k), yyjson_mut_rawcpy(d, b));
}
/* ── small mut-API shorthands (insertion order = wire order) ────────── */
static void o_str(yyjson_mut_doc *d, yyjson_mut_val *o, const char *k,
                  const char *v)
{
    /* strcpy: model strings are alive across the build, but copying makes
       the doc self-contained (mut_str* retain pointers without copying) */
    yyjson_mut_obj_add(o, yyjson_mut_str(d, k),
                       v ? yyjson_mut_strcpy(d, v) : yyjson_mut_strcpy(d, ""));
}
static void o_u32(yyjson_mut_doc *d, yyjson_mut_val *o, const char *k,
                  uint32_t v)
{
    yyjson_mut_obj_add_uint(d, o, k, v);
}
static void o_i32(yyjson_mut_doc *d, yyjson_mut_val *o, const char *k, int v)
{
    yyjson_mut_obj_add_int(d, o, k, v);
}
static void o_f4(yyjson_mut_doc *d, yyjson_mut_val *o, const char *k, float v)
{
    o_f4g(d, o, k, v);
}

/* Enum names in the manifest are *Capitalized* — the console's
   webapp/mirror.js maps them (BLEND/CLMODE/TRACK/EFFMODE/EFFDIR) and
   structuralKey() compares them for determinism. */
static const char *blend_name(dmx_blend_t b) {
    switch (b) {
    case DMX_BLEND_LTP:  return "LTP";
    case DMX_BLEND_HTP:  return "HTP";
    case DMX_BLEND_MIN:  return "MIN";
    case DMX_BLEND_MULT: return "MULT";
    }
    return "HTP";
}
static const char *clmode_name(dmx_cl_mode_t m) {
    switch (m) {
    case DMX_CL_NORMAL:   return "Normal";
    case DMX_CL_CHASER:   return "Chaser";
    case DMX_CL_SOLO:     return "Solo";
    case DMX_CL_OVERRIDE: return "Override";
    }
    return "Normal";
}
static const char *track_name(dmx_track_t t) {
    switch (t) {
    case DMX_TRACK_NONE:    return "None";
    case DMX_TRACK_CUELIST: return "Cuelist";
    case DMX_TRACK_CALL:    return "Call";
    }
    return "None";
}
static const char *res_name(dmx_res_t r) {
    return r == DMX_RES_16BIT ? "16bit" : "8bit";
}
static const char *eff_mode_name(dmx_eff_mode_t m) {
    switch (m) {
    case DMX_EFF_RELATIVE:  return "Relative";
    case DMX_EFF_ABSOLUTE:  return "Absolute";
    case DMX_EFF_ATTRACTED: return "Attracted";
    }
    return "Relative";
}
static const char *eff_dir_name(dmx_eff_dir_t d) {
    switch (d) {
    case DMX_EFF_FORWARD:  return "Forward";
    case DMX_EFF_BACKWARD: return "Backward";
    case DMX_EFF_BOUNCE:   return "Bounce";
    }
    return "Forward";
}
/* Preset scope is display-only in the console (grids show a fallback
   string); use the same lowercase scope the OSC wire uses. */
static const char *scope_name(dmx_preset_scope_t p) {
    switch (p) {
    case DMX_PRESET_SUBFIXTURE:    return "subfixture";
    case DMX_PRESET_FIXTURE_TYPE:  return "fixture_type";
    case DMX_PRESET_SAME_CHANNELS: return "same_channels";
    }
    return "subfixture";
}

/* Serialize + hand the malloc'd document to the caller (free()). */
static char *doc_write(yyjson_mut_doc *doc)
{
    char *out = yyjson_mut_write(doc, 0, NULL);
    yyjson_mut_doc_free(doc);
    if (!out) out = strdup("null");          /* OOM: last-resort stub */
    return out;
}
static char *null_doc(void)
{
    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    return doc ? doc_write(doc) : strdup("null");
}

/* ── whole-show manifest (/show) ───────────────────────────────────── */

char *dmx_show_manifest_json(const dmx_show_t *s)
{
    if (!s) return null_doc();
    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    if (!doc) return strdup("null");
    yyjson_mut_val *root = yyjson_mut_obj(doc);
    yyjson_mut_doc_set_root(doc, root);

    /* families */
    yyjson_mut_val *fams = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "families"), fams);
    for (int i = 0; i < s->n_families; i++) {
        const fam_t *fm = &s->families[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(fams, o);
        o_u32(doc, o, "id", fm->id);
        o_str(doc, o, "name", fm->name);
        o_str(doc, o, "defaultBlend", blend_name(fm->default_blend));
        o_i32(doc, o, "reactGm", fm->react_gm);
    }

    /* fixture types */
    yyjson_mut_val *fts = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "fixtureTypes"), fts);
    for (int i = 0; i < s->n_ftypes; i++) {
        const ft_t *ft = &s->ftypes[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(fts, o);
        o_u32(doc, o, "id", ft->id);
        o_str(doc, o, "name", ft->name);
        if (ft->image[0]) o_str(doc, o, "image", ft->image);
        yyjson_mut_val *gobos = yyjson_mut_arr(doc);
        yyjson_mut_obj_add(o, yyjson_mut_str(doc, "gobos"), gobos);
        for (int gb = 0; gb < ft->n_gobos; gb++) {
            const ft_gobo_t *g = &ft->gobos[gb];
            yyjson_mut_val *go = yyjson_mut_obj(doc);
            yyjson_mut_arr_append(gobos, go);
            o_str(doc, go, "name", g->name);
            o_str(doc, go, "image", g->image);
        }
        yyjson_mut_val *chans = yyjson_mut_arr(doc);
        yyjson_mut_obj_add(o, yyjson_mut_str(doc, "channels"), chans);
        for (int c = 0; c < ft->n_chans; c++) {
            const ft_chan_t *ch = &ft->chans[c];
            yyjson_mut_val *co = yyjson_mut_obj(doc);
            yyjson_mut_arr_append(chans, co);
            o_u32(doc, co, "channelType", ch->channel_type);
            o_i32(doc, co, "subId", ch->sub_id);
            o_i32(doc, co, "dmxChannel", ch->dmx_channel);
            o_str(doc, co, "res", res_name(ch->res));
            o_i32(doc, co, "invert", ch->invert);
            o_f4(doc, co, "defaultValue", ch->default_value);
        }
    }

    /* channel types */
    yyjson_mut_val *cts = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "channelTypes"), cts);
    for (int i = 0; i < s->n_chtypes; i++) {
        const chtype_t *ct = &s->chtypes[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(cts, o);
        o_u32(doc, o, "id", ct->id);
        o_u32(doc, o, "family", ct->family);
        o_str(doc, o, "name", ct->name);
        o_str(doc, o, "blend", blend_name(ct->blend));
        o_i32(doc, o, "reactGm", ct->react_gm);
        o_f4(doc, o, "defaultValue", ct->default_value);
    }

    /* fixtures */
    yyjson_mut_val *fixs = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "fixtures"), fixs);
    for (int i = 0; i < s->n_fixtures; i++) {
        const fixture_t *f = &s->fixtures[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(fixs, o);
        o_u32(doc, o, "id", f->id);
        o_str(doc, o, "name", f->name);
        o_u32(doc, o, "fixtureType", f->ft_id);
        o_i32(doc, o, "universe", f->universe);
        o_i32(doc, o, "address", f->address);
    }

    /* groups */
    yyjson_mut_val *grps = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "groups"), grps);
    for (int i = 0; i < s->n_groups; i++) {
        const group_t *g = &s->groups[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(grps, o);
        o_u32(doc, o, "id", g->id);
        o_str(doc, o, "name", g->name);
        yyjson_mut_val *lines = yyjson_mut_arr(doc);
        yyjson_mut_obj_add(o, yyjson_mut_str(doc, "lines"), lines);
        for (int l = 0; l < g->n_lines; l++) {
            const group_line_t *ln = &g->lines[l];
            yyjson_mut_val *lo = yyjson_mut_obj(doc);
            yyjson_mut_arr_append(lines, lo);
            o_i32(doc, lo, "plus", ln->plus);
            o_str(doc, lo, "target",
                  ln->target == DMX_SEL_FIXTURE ? "Fixture" : "Group");
            o_u32(doc, lo, "from", ln->from);
            o_i32(doc, lo, "thru", ln->thru);
            o_u32(doc, lo, "to", ln->to);
        }
    }

    /* presets */
    yyjson_mut_val *pres = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "presets"), pres);
    for (int i = 0; i < s->n_presets; i++) {
        const preset_t *p = &s->presets[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(pres, o);
        o_u32(doc, o, "id", p->id);
        o_str(doc, o, "name", p->name);
        o_str(doc, o, "scope", scope_name(p->scope));
        yyjson_mut_val *vals = yyjson_mut_arr(doc);
        yyjson_mut_obj_add(o, yyjson_mut_str(doc, "values"), vals);
        for (int v = 0; v < p->n_vals; v++) {
            const preset_val_t *pv = &p->vals[v];
            yyjson_mut_val *vo = yyjson_mut_obj(doc);
            yyjson_mut_arr_append(vals, vo);
            o_u32(doc, vo, "fixtureId", pv->fixture_id);
            o_i32(doc, vo, "subId", pv->sub_id);
            o_u32(doc, vo, "channelType", pv->channel_type);
            o_f4(doc, vo, "value", pv->value);
        }
    }

    /* cuelists + cues */
    yyjson_mut_val *cls = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "cuelists"), cls);
    for (int i = 0; i < s->n_cuelists; i++) {
        const cuelist_t *cl = &s->cuelists[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(cls, o);
        o_u32(doc, o, "id", cl->id);
        o_str(doc, o, "name", cl->name);
        o_str(doc, o, "mode", clmode_name(cl->mode));
        o_str(doc, o, "tracking", track_name(cl->tracking));
        o_f4(doc, o, "fadeSec", cl->fade_sec);
        o_f4(doc, o, "offFadeSec", cl->off_fade_sec);
        if (cl->tc_enabled) o_i32(doc, o, "tcEnabled", cl->tc_enabled);
        if (cl->tc_offset_sec != 0.0f) o_f4(doc, o, "tcOffsetSec", cl->tc_offset_sec);
        yyjson_mut_val *cues = yyjson_mut_arr(doc);
        yyjson_mut_obj_add(o, yyjson_mut_str(doc, "cues"), cues);
        for (int c = 0; c < cl->n_cues; c++) {
            const cue_t *cue = &cl->cues[c];
            yyjson_mut_val *co = yyjson_mut_obj(doc);
            yyjson_mut_arr_append(cues, co);
            o_f4(doc, co, "cueId", cue->cue_id);
            o_str(doc, co, "name", cue->name);
            o_f4(doc, co, "fadeSec", cue->fade_sec);
            o_f4(doc, co, "delaySec", cue->delay_sec);
            o_f4(doc, co, "autoFollowSec", cue->auto_follow_sec);
            if (cue->tc_time_sec > 0) o_f4(doc, co, "tcTimeSec", cue->tc_time_sec);
            yyjson_mut_val *entries = yyjson_mut_arr(doc);
            yyjson_mut_obj_add(co, yyjson_mut_str(doc, "entries"), entries);
            for (int e = 0; e < cue->n_entries; e++) {
                const cue_entry_t *en = &cue->entries[e];
                yyjson_mut_val *eo = yyjson_mut_obj(doc);
                yyjson_mut_arr_append(entries, eo);
                o_u32(doc, eo, "fixtureId", en->fixture_id);
                o_i32(doc, eo, "subId", en->sub_id);
                o_u32(doc, eo, "channelType", en->channel_type);
                o_f4(doc, eo, "value", en->value);
            }
        }
    }

    /* speed masters (todo/06) */
    yyjson_mut_val *sms = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "speedmasters"), sms);
    for (int i = 0; i < s->n_speedmasters; i++) {
        const speedmaster_t *sm = &s->speedmasters[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(sms, o);
        o_u32(doc, o, "id", sm->id);
        o_str(doc, o, "name", sm->name);
        o_f4(doc, o, "bpm", sm->bpm);
    }

    /* effects */
    yyjson_mut_val *effs = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "effects"), effs);
    for (int i = 0; i < s->n_effects; i++) {
        const effect_t *e = &s->effects[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(effs, o);
        o_u32(doc, o, "id", e->id);
        o_str(doc, o, "name", e->name);
        o_f4(doc, o, "speedHz", e->speed_hz);
        o_f4(doc, o, "size", e->size);
        yyjson_mut_val *rows = yyjson_mut_arr(doc);
        yyjson_mut_obj_add(o, yyjson_mut_str(doc, "rows"), rows);
        for (int r = 0; r < e->n_rows; r++) {
            const eff_row_t *row = &e->rows[r];
            yyjson_mut_val *ro = yyjson_mut_obj(doc);
            yyjson_mut_arr_append(rows, ro);
            o_u32(doc, ro, "group", row->group_id);
            o_u32(doc, ro, "channelType", row->channel_type);
            o_u32(doc, ro, "curve", (unsigned)row->curve_id);
            o_f4(doc, ro, "curveOrigin", row->curve_origin);
            o_f4(doc, ro, "rateHz", row->rate_hz);
            o_f4(doc, ro, "size", row->size);
            o_str(doc, ro, "mode", eff_mode_name(row->mode));
            o_str(doc, ro, "direction", eff_dir_name(row->direction));
            o_i32(doc, ro, "buddying", row->buddying);
            o_i32(doc, ro, "wings", row->wings);
            o_f4(doc, ro, "offset", row->offset);
            o_f4(doc, ro, "swing", row->swing);
            o_f4(doc, ro, "seed", row->seed);
            o_f4(doc, ro, "width", row->width);
            o_u32(doc, ro, "master", row->master_id);
        }
    }

    /* interfaces */
    yyjson_mut_val *ifs = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "interfaces"), ifs);
    for (int i = 0; i < s->n_ifaces; i++) {
        const iface_t *ifc = &s->interfaces[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(ifs, o);
        o_u32(doc, o, "id", ifc->id);
        o_str(doc, o, "name", ifc->name);
        o_i32(doc, o, "enabled", ifc->enabled);
        o_str(doc, o, "protocol", ifc->protocol);
        o_str(doc, o, "host", ifc->host);
        o_u32(doc, o, "port", (unsigned)ifc->dst_port);
        o_u32(doc, o, "net", (unsigned)ifc->net);
        o_u32(doc, o, "subnet", (unsigned)ifc->subnet);
        o_u32(doc, o, "artUniverse", (unsigned)ifc->art_uni);
        o_u32(doc, o, "universe", (unsigned)ifc->universe);
    }

    /* programmer */
    yyjson_mut_val *prog = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "programmer"), prog);
    for (int i = 0; i < s->n_prog; i++) {
        const prog_entry_t *p = &s->prog[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(prog, o);
        o_u32(doc, o, "fixtureId", p->fixture_id);
        o_i32(doc, o, "subId", p->sub_id);
        o_u32(doc, o, "channelType", p->channel_type);
        o_f4(doc, o, "value", p->value);
    }

    return doc_write(doc);
}

/* ── live engine state (/runtime) ────────────────────────────────────
   Built from the runtime snapshot — the model's readback contract — so
   this file never touches engine internals. `s` is the show `se` was
   compiled from (programmer + cue ids live in the model). */

char *dmx_show_runtime_state_json(const dmx_show_engine_t *se,
                                  const dmx_show_t *s)
{
    if (!se || !s) return null_doc();
    dmx_show_runtime_snap_t *snap = dmx_show_runtime_capture(se);
    if (!snap) return null_doc();

    yyjson_mut_doc *doc = yyjson_mut_doc_new(NULL);
    if (!doc) { dmx_show_runtime_snap_free(snap); return strdup("null"); }
    yyjson_mut_val *root = yyjson_mut_obj(doc);
    yyjson_mut_doc_set_root(doc, root);

    o_f4(doc, root, "grandMaster", snap->grand_master);

    yyjson_mut_val *gms = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "groupMasters"), gms);
    for (int i = 0; i < snap->n_gms; i++) {
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(gms, o);
        o_u32(doc, o, "group", snap->gms[i].group);
        o_f4(doc, o, "level", snap->gms[i].level);
    }

    yyjson_mut_obj_add_uint(doc, root, "timeUs", snap->time_us);

    yyjson_mut_val *cls = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "cuelists"), cls);
    for (int i = 0; i < snap->n_cls; i++) {
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(cls, o);
        o_u32(doc, o, "id", snap->cls[i].id);
        o_f4(doc, o, "activeCueId", snap->cls[i].cue);
        o_f4(doc, o, "level", snap->cls[i].level);
    }

    yyjson_mut_val *effs = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "effects"), effs);
    for (int i = 0; i < snap->n_effs; i++) {
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(effs, o);
        o_u32(doc, o, "id", snap->effs[i].id);
        o_f4(doc, o, "size", snap->effs[i].size);
    }

    yyjson_mut_val *prog = yyjson_mut_arr(doc);
    yyjson_mut_obj_add(root, yyjson_mut_str(doc, "programmer"), prog);
    for (int i = 0; i < s->n_prog; i++) {
        const prog_entry_t *p = &s->prog[i];
        yyjson_mut_val *o = yyjson_mut_obj(doc);
        yyjson_mut_arr_append(prog, o);
        o_u32(doc, o, "fixtureId", p->fixture_id);
        o_i32(doc, o, "subId", p->sub_id);
        o_u32(doc, o, "channelType", p->channel_type);
        o_f4(doc, o, "value", p->value);
    }

    char *out = doc_write(doc);
    dmx_show_runtime_snap_free(snap);
    return out;
}

/* gdtf_import.c — see gdtf_import.h.
 *
 * One streaming pass over description.xml: AttributeDefinitions build
 * an attribute→feature-group-pretty map, then each DMXMode materializes
 * into one fixture type (slots staged, sorted by DMX address, flushed
 * at </DMXMode>). */
#include "gdtf_import.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <ctype.h>

#include "dmx_show_internal.h"
#include "zipread.h"
#include "xmlread.h"

/* ── small string helpers ──────────────────────────────────────────── */
static void s_copy(char *dst, size_t cap, const char *src, size_t n)
{
    if (n > cap - 1) n = cap - 1;
    memcpy(dst, src, n);
    dst[n] = '\0';
}

static int s_eq_ci(const char *a, const char *b, size_t blen)
{
    return strlen(a) == blen && !strncasecmp(a, b, blen);
}

/** Lowercase; runs of non-alphanumerics collapse to one '_'. */
static void s_slug(const char *in, char *out, size_t cap)
{
    size_t n = 0;
    for (const char *p = in; *p && n < cap - 1; p++) {
        if (isalnum((unsigned char)*p))
            out[n++] = (char)tolower((unsigned char)*p);
        else if (n && out[n - 1] != '_')
            out[n++] = '_';
    }
    while (n && out[n - 1] == '_') n--;
    out[n] = '\0';
}

/* ── GDTF attribute → channel-type alias table ────────────────────────
   Matched case-insensitively (slugged) against, in order: the channel
   function's sub-Attribute, its Name, then the LogicalChannel
   Attribute. Unmatched attributes fall back to "<feature-group pretty>"
   family + the slugged attribute as channel type (LTP, no GM), so ANY
   personality imports without touching this table. */
typedef struct {
    const char *key;          /* slugged GDTF attribute/function name */
    const char *family;
    const char *ct;
    dmx_blend_t blend;
    int react_gm;
} alias_t;

static const alias_t ALIASES[] = {
    /* intensity */
    { "dimmer",          "Dimmers", "intensity", DMX_BLEND_HTP, 1 },
    { "intensitymaster", "Dimmers", "intensity", DMX_BLEND_HTP, 1 },
    { "virtualdimmer",   "Dimmers", "intensity", DMX_BLEND_HTP, 1 },
    { "brightness",      "Dimmers", "intensity", DMX_BLEND_HTP, 1 },
    /* color components (function names included: RGB channels carry
       their components as ChannelFunctions named Red/Green/Blue) */
    { "coloradd_r", "Color", "red",     DMX_BLEND_LTP, 0 },
    { "red",        "Color", "red",     DMX_BLEND_LTP, 0 },
    { "coloradd_g", "Color", "green",   DMX_BLEND_LTP, 0 },
    { "green",      "Color", "green",   DMX_BLEND_LTP, 0 },
    { "coloradd_b", "Color", "blue",    DMX_BLEND_LTP, 0 },
    { "blue",       "Color", "blue",    DMX_BLEND_LTP, 0 },
    { "coloradd_c", "Color", "cyan",    DMX_BLEND_LTP, 0 },
    { "cyan",       "Color", "cyan",    DMX_BLEND_LTP, 0 },
    { "coloradd_m", "Color", "magenta", DMX_BLEND_LTP, 0 },
    { "magenta",    "Color", "magenta", DMX_BLEND_LTP, 0 },
    { "coloradd_y", "Color", "yellow",  DMX_BLEND_LTP, 0 },
    { "yellow",     "Color", "yellow",  DMX_BLEND_LTP, 0 },
    { "coloradd_amber", "Color", "amber", DMX_BLEND_LTP, 0 },
    { "amber",          "Color", "amber", DMX_BLEND_LTP, 0 },
    { "coloradd_lime",  "Color", "lime",  DMX_BLEND_LTP, 0 },
    { "lime",           "Color", "lime",  DMX_BLEND_LTP, 0 },
    { "coloradd_uv",    "Color", "uv",    DMX_BLEND_LTP, 0 },
    { "uv",             "Color", "uv",    DMX_BLEND_LTP, 0 },
    { "coloradd_w",     "Color", "white", DMX_BLEND_LTP, 0 },
    { "coloradd_white", "Color", "white", DMX_BLEND_LTP, 0 },
    { "white",          "Color", "white", DMX_BLEND_LTP, 0 },
    /* color temperature */
    { "cto",           "Color", "cto", DMX_BLEND_LTP, 0 },
    { "colortemp_cto", "Color", "cto", DMX_BLEND_LTP, 0 },
    { "ctc",           "Color", "ctc", DMX_BLEND_LTP, 0 },
    { "colortemp_ctc", "Color", "ctc", DMX_BLEND_LTP, 0 },
    /* position */
    { "pan",  "Position", "pan",  DMX_BLEND_LTP, 0 },
    { "tilt", "Position", "tilt", DMX_BLEND_LTP, 0 },
    /* beam shaping */
    { "zoom",          "Beams", "zoom",   DMX_BLEND_LTP, 0 },
    { "focus",         "Beams", "focus",  DMX_BLEND_LTP, 0 },
    { "iris",          "Beams", "iris",   DMX_BLEND_LTP, 0 },
    { "strobe",        "Beams", "strobe", DMX_BLEND_LTP, 0 },
    { "shutterstrobe", "Beams", "strobe", DMX_BLEND_LTP, 0 },
    { "shutter1strobe",  "Beams", "strobe", DMX_BLEND_LTP, 0 },
    { "shutterstrobe1",  "Beams", "strobe", DMX_BLEND_LTP, 0 },
    { "shutter",         "Beams", "shutter", DMX_BLEND_LTP, 0 },
    { "shutter1",        "Beams", "shutter", DMX_BLEND_LTP, 0 },
    { "prism1",        "Beams", "prism1", DMX_BLEND_LTP, 0 },
    { "prismfront1",   "Beams", "prism1", DMX_BLEND_LTP, 0 },
    { "prism2",        "Beams", "prism2", DMX_BLEND_LTP, 0 },
    { "shaper",        "Beams", "shaper", DMX_BLEND_LTP, 0 },
    { "framing",       "Beams", "shaper", DMX_BLEND_LTP, 0 },
    /* gobo wheels (their named ChannelSets become gobo slots) */
    { "gobo1",           "Gobos", "gobo1", DMX_BLEND_LTP, 0 },
    { "gobo1posonwheel", "Gobos", "gobo1", DMX_BLEND_LTP, 0 },
    { "gobo2",           "Gobos", "gobo2", DMX_BLEND_LTP, 0 },
    { "gobo2posonwheel", "Gobos", "gobo2", DMX_BLEND_LTP, 0 },
    { "gobo3",           "Gobos", "gobo3", DMX_BLEND_LTP, 0 },
    { "gobo4",           "Gobos", "gobo4", DMX_BLEND_LTP, 0 },
    { NULL, NULL, NULL, DMX_BLEND_LTP, 0 },
};

static const alias_t *alias_find(const char *slug)
{
    for (const alias_t *a = ALIASES; a->key; a++)
        if (!strcmp(a->key, slug)) return a;
    return NULL;
}

static int goboish(const char *slug)
{
    return slug && !strncmp(slug, "gobo", 4);
}

/* ── parse state ───────────────────────────────────────────────────── */

#define MAX_OFFS       32
#define MAX_FUNCS       8
#define MAX_SETS       32
#define MAX_ATTRMAP   256               /* attribute → family pretty map */
#define MAX_GRP        64               /* feature-group name → pretty   */
#define MAX_SLOTS     128               /* = CAP_FT_CH                   */
#define MAX_STAGED_GOBO 32

typedef struct {
    char name[64];                     /* function Name (may be empty)  */
    char attr[64];                     /* function Attribute (sub-attr) */
    unsigned def_v; int def_n; int has_def;
    char sets[MAX_SETS][64];           /* named ChannelSets (steps)     */
    int n_sets;
} func_t;

typedef struct {
    int offs[MAX_OFFS];
    int n_off;
    long brk;                          /* DMXBreak, 1-based             */
    char attribute[64];                /* LogicalChannel Attribute      */
    unsigned def_v; int def_n;
    func_t funcs[MAX_FUNCS];
    int n_funcs;
} chan_t;

typedef struct {
    dmx_id_t ct;
    int chan;                          /* 1-based DMX address           */
    dmx_res_t res;
    float def;
} slot_t;

typedef struct {
    dmx_show_t *S;
    gdtf_import_result_t *out;
    char want_mode[64];                /* mode filter ("" = all)        */
    int multi_mode;                    /* >1 DMXMode in the file        */

    /* AttributeDefinitions */
    struct { char name[64]; char pretty[64]; } grpmap[MAX_GRP];
    int n_grpmap;
    struct { char attr[64]; char family[64]; } amap[MAX_ATTRMAP];
    int n_amap;

    /* current mode */
    char mode_name[64];
    int importing_mode;
    char ft_name[GDTF_IMP_NAME_CAP];

    /* current DMXChannel */
    chan_t ch;
    int in_channel;

    /* staged slots + gobo names of the current mode */
    slot_t slots[MAX_SLOTS];
    int n_slots;
    char gobos[MAX_STAGED_GOBO][64];
    int n_gobos;
} imp_t;

static void imp_warn(imp_t *m, const char *fmt, ...)
{
    if (m->out->n_warnings >= GDTF_IMP_MAX_WARN) return;
    char buf[128];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof buf, fmt, ap);
    va_end(ap);
    s_copy(m->out->warnings[m->out->n_warnings++],
           sizeof m->out->warnings[0], buf, strlen(buf));
}

/* next free operator-assigned id in a collection */
static dmx_id_t next_free_id(const dmx_show_t *S,
                             int (*find)(const dmx_show_t *, dmx_id_t))
{
    dmx_id_t id = 1;
    while (find(S, id) >= 0) id++;
    return id;
}

/** Resolve (family, ct, blend, gm) to an EXISTING channel type by
 *  case-insensitive name — imported personalities share presets and
 *  effects with the rest of the show — creating family + type when new.
 *  Returns the ct id or DMX_ID_NONE. */
static dmx_id_t resolve_ct(imp_t *m, const char *family, const char *ct,
                           dmx_blend_t blend, int react_gm)
{
    dmx_show_t *S = m->S;
    for (int i = 0; i < S->n_chtypes; i++)
        if (S->chtypes[i].name[0] && s_eq_ci(S->chtypes[i].name, ct, strlen(ct)))
            return S->chtypes[i].id;

    dmx_id_t fam_id = DMX_ID_NONE;
    for (int i = 0; i < S->n_families; i++)
        if (s_eq_ci(S->families[i].name, family, strlen(family)))
            { fam_id = S->families[i].id; break; }
    if (fam_id == DMX_ID_NONE) {
        fam_id = next_free_id(S, find_fam);
        if (dmx_show_add_family(S, fam_id, family, blend, react_gm) == DMX_ID_NONE)
            return DMX_ID_NONE;
    }
    dmx_id_t ct_id = next_free_id(S, find_chtype);
    if (dmx_show_add_channel_type(S, ct_id, fam_id, ct, blend, react_gm, 0.0f)
        == DMX_ID_NONE)
        return DMX_ID_NONE;
    return ct_id;
}

/** Alias lookup (or unknown-attribute fallback) → channel type id. */
static dmx_id_t map_attr(imp_t *m, const char *name,
                         const char *fallback, const char *grp_pretty)
{
    char slug[64];
    s_slug(name, slug, sizeof slug);
    const alias_t *a = alias_find(slug);
    if (a) return resolve_ct(m, a->family, a->ct, a->blend, a->react_gm);

    char ct[64];
    s_slug(fallback && fallback[0] ? fallback : name, ct, sizeof ct);
    if (!ct[0]) s_copy(ct, sizeof ct, "aux", 3);
    return resolve_ct(m,
                      grp_pretty && grp_pretty[0] ? grp_pretty : "Beams",
                      ct, DMX_BLEND_LTP, 0);
}

/** Feature-group pretty name for attribute `name` ("" when unknown). */
static void amap_family(const imp_t *m, const char *name, char *out, size_t cap)
{
    out[0] = '\0';
    for (int i = 0; i < m->n_amap; i++)
        if (s_eq_ci(m->amap[i].attr, name, strlen(name))) {
            s_copy(out, cap, m->amap[i].family, strlen(m->amap[i].family));
            return;
        }
}

/** Parse a DMXValue "v/n" (byte count optional, default 1; a trailing
 *  's' shift flag is tolerated and ignored). Returns 1 on success. */
static int parse_dmx_value(const char *s, unsigned *v, int *n)
{
    if (!s || !*s) return 0;
    char *endp = NULL;
    unsigned long vv = strtoul(s, &endp, 10);
    if (endp == s) return 0;
    *v = (unsigned)vv;
    *n = 1;
    if (*endp == '/') {
        long nn = strtol(endp + 1, &endp, 10);
        if (nn >= 1 && nn <= 4) *n = (int)nn;
    }
    return 1;
}

/** Normalize a DMXValue to 0..1 (byte-mirroring semantics: the ratio
 *  of the value's own declared byte width). */
static float norm_value(unsigned v, int n)
{
    if (n < 1 || n > 4) n = 1;
    double full = (double)((1ULL << (8 * n)) - 1ULL);
    double f = (double)v / full;
    if (f < 0.0) f = 0.0;
    if (f > 1.0) f = 1.0;
    return (float)f;
}

/** Parse the Offset list "1,2,3". Any "None" token ⇒ virtual (-1);
 *  malformed ⇒ -2. */
static int parse_offsets(const char *s, int *offs, int *n_off)
{
    *n_off = 0;
    if (!s || !*s) return -1;
    const char *p = s;
    while (*p) {
        char tok[24];
        size_t k = 0;
        while (*p == ' ' || *p == '\t') p++;
        while (*p && *p != ',' && k < sizeof tok - 1) tok[k++] = *p++;
        tok[k] = '\0';
        if (*p == ',') p++;
        if (!tok[0]) continue;
        char *endp = NULL;
        long v = strtol(tok, &endp, 10);
        if (endp == tok || *endp != '\0') {
            if (!strcasecmp(tok, "none")) return -1;
            return -2;
        }
        if (v < 1 || v > 512) return -2;
        if (*n_off < MAX_OFFS) offs[(*n_off)++] = (int)v;
    }
    return *n_off ? 0 : -1;
}

static void stage_slot(imp_t *m, dmx_id_t ct, int chan, dmx_res_t res, float def)
{
    if (ct == DMX_ID_NONE || m->n_slots >= MAX_SLOTS) return;
    m->slots[m->n_slots].ct = ct;
    m->slots[m->n_slots].chan = chan;
    m->slots[m->n_slots].res = res;
    m->slots[m->n_slots].def = def;
    m->n_slots++;
}

/** Stage a gobo function's named ChannelSets (deduped). */
static void stage_sets(imp_t *m, const func_t *fn)
{
    for (int i = 0; i < fn->n_sets; i++) {
        if (m->n_gobos >= MAX_STAGED_GOBO) return;
        int dup = 0;
        for (int j = 0; j < m->n_gobos && !dup; j++)
            dup = !strcasecmp(m->gobos[j], fn->sets[i]);
        if (dup) continue;
        s_copy(m->gobos[m->n_gobos++], sizeof m->gobos[0],
               fn->sets[i], strlen(fn->sets[i]));
    }
}

/** Materialize one parsed DMXChannel into staged slots (on </DMXChannel>). */
static void emit_channel(imp_t *m)
{
    chan_t *ch = &m->ch;
    if (!m->importing_mode) goto done;

    if (ch->brk > 1) {
        imp_warn(m, "mode %s: '%s' on break %ld skipped (break 1 only)",
                 m->mode_name, ch->attribute, ch->brk);
        goto done;
    }
    if (!ch->attribute[0]) {
        imp_warn(m, "mode %s: DMXChannel without Attribute skipped", m->mode_name);
        goto done;
    }
    if (ch->n_off == 0) {
        imp_warn(m, "mode %s: virtual channel '%s' skipped",
                 m->mode_name, ch->attribute);
        goto done;
    }

    {
        char fam_pretty[64];
        amap_family(m, ch->attribute, fam_pretty, sizeof fam_pretty);

        /* N functions over exactly N addresses = per-byte components
           (the standard RGB/RGBW encoding); otherwise the whole
           channel is ONE value: 1 address → 8-bit, 2+ → 16-bit. */
        int per_byte = (ch->n_funcs >= 2 && ch->n_funcs == ch->n_off);

        if (!per_byte) {
            const func_t *fn = &ch->funcs[0];
            const char *key = fn->attr[0] ? fn->attr : ch->attribute;
            dmx_id_t ct = map_attr(m, key, ch->attribute, fam_pretty);
            stage_slot(m, ct, ch->offs[0],
                       ch->n_off >= 2 ? DMX_RES_16BIT : DMX_RES_8BIT,
                       fn->has_def ? norm_value(fn->def_v, fn->def_n)
                                   : norm_value(ch->def_v, ch->def_n));
            char slug[64];
            s_slug(key, slug, sizeof slug);
            if (goboish(slug) && fn->n_sets) stage_sets(m, fn);
        } else {
            for (int i = 0; i < ch->n_funcs && i < ch->n_off; i++) {
                const func_t *fn = &ch->funcs[i];
                const char *key = fn->attr[0] ? fn->attr
                                  : (fn->name[0] ? fn->name : ch->attribute);
                dmx_id_t ct = map_attr(m, key, ch->attribute, fam_pretty);
                stage_slot(m, ct, ch->offs[i], DMX_RES_8BIT,
                           fn->has_def ? norm_value(fn->def_v, fn->def_n)
                                       : norm_value(ch->def_v, ch->def_n));
                char slug[64];
                s_slug(key, slug, sizeof slug);
                if (goboish(slug) && fn->n_sets) stage_sets(m, fn);
            }
        }
    }

done:
    memset(&m->ch, 0, sizeof m->ch);
    m->in_channel = 0;
}

/** Flush staged slots + gobos into a new fixture type (on </DMXMode>).
 *  Returns the number of channel slots written, -1 when nothing. */
static int flush_fixture_type(imp_t *m)
{
    dmx_show_t *S = m->S;
    if (!m->n_slots) return -1;

    /* sort slots by DMX address (insertion sort; stable) */
    for (int i = 1; i < m->n_slots; i++) {
        slot_t s = m->slots[i];
        int j = i - 1;
        while (j >= 0 && m->slots[j].chan > s.chan) {
            m->slots[j + 1] = m->slots[j];
            j--;
        }
        m->slots[j + 1] = s;
    }

    dmx_id_t id = next_free_id(S, find_ft);
    if (dmx_show_add_fixture_type(S, id, m->ft_name) == DMX_ID_NONE)
        return -1;
    int written = 0;
    for (int i = 0; i < m->n_slots; i++)
        if (dmx_show_ft_add_channel(S, id, m->slots[i].ct, 0,
                                    m->slots[i].chan, m->slots[i].res,
                                    0, 0, m->slots[i].def) >= 0)
            written++;
    for (int i = 0; i < m->n_gobos; i++)
        dmx_show_ft_add_gobo(S, id, m->gobos[i], "");

    if (m->out->n_types < GDTF_IMP_MAX_TYPES) {
        gdtf_imported_t *d = &m->out->types[m->out->n_types++];
        d->ft_id = id;
        s_copy(d->name, sizeof d->name, m->ft_name, strlen(m->ft_name));
        d->n_channels = written;
    }
    m->n_slots = 0;
    m->n_gobos = 0;
    return written;
}

/* ── XML walk ──────────────────────────────────────────────────────── */

#define TAG_IS(lit) (r->tag_len == strlen(lit) && !strncasecmp(r->tag, lit, strlen(lit)))

static void start_element(imp_t *m, xml_reader_t *r)
{
    char v[128];

    if (TAG_IS("FixtureType")) {
        if (xml_attr(r, "Manufacturer", v, sizeof v))
            s_copy(m->out->manufacturer, sizeof m->out->manufacturer, v, strlen(v));
        if (xml_attr(r, "Name", v, sizeof v))
            s_copy(m->out->fixture, sizeof m->out->fixture, v, strlen(v));
        return;
    }

    if (TAG_IS("FeatureGroup")) {
        char name[64] = "", pretty[64] = "";
        if (xml_attr(r, "Name", v, sizeof v))
            s_copy(name, sizeof name, v, strlen(v));
        if (xml_attr(r, "Pretty", v, sizeof v))
            s_copy(pretty, sizeof pretty, v, strlen(v));
        if (name[0] && m->n_grpmap < MAX_GRP) {
            s_copy(m->grpmap[m->n_grpmap].name, 64, name, strlen(name));
            s_copy(m->grpmap[m->n_grpmap].pretty, 64,
                   pretty[0] ? pretty : name, strlen(pretty[0] ? pretty : name));
            m->n_grpmap++;
        }
        return;
    }

    if (TAG_IS("Attribute")) {
        char name[64] = "", feat[96] = "";
        if (xml_attr(r, "Name", v, sizeof v))
            s_copy(name, sizeof name, v, strlen(v));
        if (xml_attr(r, "Feature", v, sizeof v))
            s_copy(feat, sizeof feat, v, strlen(v));
        if (!name[0] || m->n_amap >= MAX_ATTRMAP) return;
        /* Feature="Group.Feature" → the group's pretty name */
        char fam[64] = "";
        const char *dot = strchr(feat, '.');
        size_t gl = dot ? (size_t)(dot - feat) : strlen(feat);
        if (gl > 0 && gl < 64) {
            char grp[64];
            memcpy(grp, feat, gl);
            grp[gl] = '\0';
            for (int i = 0; i < m->n_grpmap; i++)
                if (!strcasecmp(m->grpmap[i].name, grp)) {
                    s_copy(fam, sizeof fam, m->grpmap[i].pretty,
                           strlen(m->grpmap[i].pretty));
                    break;
                }
        }
        s_copy(m->amap[m->n_amap].attr, 64, name, strlen(name));
        s_copy(m->amap[m->n_amap].family, 64, fam, strlen(fam));
        m->n_amap++;
        return;
    }

    if (TAG_IS("DMXMode")) {
        m->mode_name[0] = '\0';
        if (xml_attr(r, "Name", v, sizeof v))
            s_copy(m->mode_name, sizeof m->mode_name, v, strlen(v));
        m->importing_mode = !m->want_mode[0] ||
                            !strcasecmp(m->want_mode, m->mode_name);
        if (!m->importing_mode) return;
        /* display name "Manufacturer Name" (+ " Mode" when the file
           carries several modes or one was picked explicitly) */
        int with_mode = m->multi_mode || m->want_mode[0];
        snprintf(m->ft_name, sizeof m->ft_name, "%s%s%s%s%s",
                 m->out->manufacturer,
                 m->out->manufacturer[0] && m->out->fixture[0] ? " " : "",
                 m->out->fixture,
                 with_mode ? " " : "",
                 with_mode ? m->mode_name : "");
        m->n_slots = 0;
        m->n_gobos = 0;
        return;
    }

    if (!m->importing_mode) return;

    if (TAG_IS("DMXChannel")) {
        memset(&m->ch, 0, sizeof m->ch);
        m->ch.brk = 1;
        m->in_channel = 1;
        if (xml_attr(r, "DMXBreak", v, sizeof v)) {
            long b = strtol(v, NULL, 10);
            if (b >= 1) m->ch.brk = b;
        }
        if (xml_attr(r, "Offset", v, sizeof v)) {
            int rc = parse_offsets(v, m->ch.offs, &m->ch.n_off);
            if (rc == -2)
                imp_warn(m, "mode %s: bad Offset '%s'", m->mode_name, v);
        }
        if (xml_attr(r, "Default", v, sizeof v))
            parse_dmx_value(v, &m->ch.def_v, &m->ch.def_n);
        return;
    }

    if (!m->in_channel) return;

    if (TAG_IS("LogicalChannel")) {
        if (xml_attr(r, "Attribute", v, sizeof v))
            s_copy(m->ch.attribute, sizeof m->ch.attribute, v, strlen(v));
        return;
    }

    if (TAG_IS("ChannelFunction")) {
        if (m->ch.n_funcs >= MAX_FUNCS) return;
        func_t *fn = &m->ch.funcs[m->ch.n_funcs++];
        if (xml_attr(r, "Name", v, sizeof v))
            s_copy(fn->name, sizeof fn->name, v, strlen(v));
        if (xml_attr(r, "Attribute", v, sizeof v))
            s_copy(fn->attr, sizeof fn->attr, v, strlen(v));
        unsigned dv; int dn;
        if (xml_attr(r, "Default", v, sizeof v) && parse_dmx_value(v, &dv, &dn)) {
            fn->has_def = 1;
            fn->def_v = dv;
            fn->def_n = dn;
        }
        return;
    }

    if (TAG_IS("ChannelSet") && m->ch.n_funcs > 0) {
        func_t *fn = &m->ch.funcs[m->ch.n_funcs - 1];
        if (fn->n_sets < MAX_SETS && xml_attr(r, "Name", v, sizeof v) && v[0])
            s_copy(fn->sets[fn->n_sets++], sizeof fn->sets[0], v, strlen(v));
        return;
    }
}

static void end_element(imp_t *m, xml_reader_t *r)
{
    if (TAG_IS("DMXChannel")) {
        if (m->in_channel) emit_channel(m);
        return;
    }
    if (TAG_IS("DMXMode")) {
        if (m->importing_mode) {
            if (!m->n_slots)
                imp_warn(m, "mode %s produced no channels", m->mode_name);
            else
                flush_fixture_type(m);
        }
        m->importing_mode = 0;
        return;
    }
}

/* ── entry point ───────────────────────────────────────────────────── */

/** Count "<DMXMode " occurrences (bounded, case-insensitive) — the
 *  multi-mode naming decision. */
static int count_modes(const char *buf, size_t len)
{
    int n = 0;
    for (size_t i = 0; i + 9 <= len; i++) {
        if ((buf[i] == '<') && !strncasecmp(buf + i + 1, "dmxmode ", 8)) n++;
    }
    return n;
}

int gdtf_import(dmx_show_t *S,
                const unsigned char *zip, size_t len,
                const char *mode,
                gdtf_import_result_t *out,
                char *err, size_t errcap)
{
    memset(out, 0, sizeof *out);
    if (errcap) err[0] = '\0';

    zip_entry_t xml;
    if (zip_read_entry(zip, len, "description.xml", &xml) < 0) {
        snprintf(err, errcap, "no description.xml in package");
        return -1;
    }

    imp_t m;
    memset(&m, 0, sizeof m);
    m.S = S;
    m.out = out;
    s_copy(m.want_mode, sizeof m.want_mode, mode ? mode : "", mode ? strlen(mode) : 0);
    m.multi_mode = count_modes((const char *)xml.data, xml.len) > 1;
    xml_reader_t r;
    xml_open(&r, (const char *)xml.data, xml.len);
    xml_event_t ev;
    int failed = 0;
    while ((ev = xml_next(&r)) != XML_EOF) {
        if (ev == XML_ERROR) {
            snprintf(err, errcap, "description.xml: %s", r.err);
            failed = 1;
            break;
        }
        if (ev == XML_START) start_element(&m, &r);
        else if (ev == XML_END) end_element(&m, &r);
    }
    zip_entry_free(&xml);

    if (failed) {
        /* a parse error mid-mode may have left a partial type behind */
        if (out->n_types == 0) return -1;
        imp_warn(&m, "stopped early: %s", err);
        return 0;
    }
    if (out->n_types == 0) {
        snprintf(err, errcap, "no DMXMode%s%s imported",
                 m.want_mode[0] ? " named " : "", m.want_mode);
        return -1;
    }
    return 0;
}

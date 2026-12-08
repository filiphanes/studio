/* test_gdtf — exercise the GDTF fixture-type importer end-to-end over
 * synthetic .gdtf packages built in memory (stored-method ZIP entries;
 * the reader ignores CRCs, so no CRC table needed here).
 *
 * Covers todo/02 acceptance pieces: mode→fixture-type expansion,
 * attribute→channel-type aliasing (incl. reusing existing types),
 * 8/16-bit resolution from the Offset shape, RGB component split,
 * wheel ChannelSets → gobo slots, unknown-attribute fallback, default
 * normalization, mode filtering, soft-skip warnings (break 2, virtual
 * channels), hard-error reporting (missing/malformed description.xml),
 * and a compile-and-tick smoke of the imported model.
 *
 * Build: make -C c test-gdtf ; ./c/test_gdtf     (exit code = failures)
 */
#include "../dmx_show_internal.h"
#include "gdtf_import.h"
#include "xmlread.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int g_fails = 0;
#define CHECK(cond, msg) do { \
    if (!(cond)) { fprintf(stderr, "FAIL: %s\n", msg); g_fails++; } \
} while (0)

/* ── growable byte buffer ──────────────────────────────────────────── */
typedef struct { unsigned char *b; size_t len, cap; } buf_t;

static void bput(buf_t *z, const void *p, size_t n)
{
    if (z->len + n > z->cap) {
        z->cap = (z->len + n) * 2 + 256;
        z->b = realloc(z->b, z->cap);
    }
    memcpy(z->b + z->len, p, n);
    z->len += n;
}
static void put16(buf_t *z, unsigned v)
{
    unsigned char t[2] = { (unsigned char)v, (unsigned char)(v >> 8) };
    bput(z, t, 2);
}
static void put32(buf_t *z, unsigned long v)
{
    unsigned char t[4] = {
        (unsigned char)v, (unsigned char)(v >> 8),
        (unsigned char)(v >> 16), (unsigned char)(v >> 24),
    };
    bput(z, t, 4);
}

/* Append one STORED entry; remembers its offset for the central dir. */
static void zip_begin(buf_t *z) { z->len = 0; }

#define MAX_ZIP_FILES 8
static struct { char name[64]; size_t lho, csize, usize; } zfiles[MAX_ZIP_FILES];
static int nzfiles = 0;

static void zip_add(buf_t *z, const char *name, const char *data, size_t len)
{
    unsigned lho = (unsigned)z->len;
    put32(z, 0x04034b50u);          /* local file header */
    put16(z, 20);                   /* version needed    */
    put16(z, 0);                    /* flags             */
    put16(z, 0);                    /* method: stored    */
    put16(z, 0); put16(z, 0);       /* time/date         */
    put32(z, 0);                    /* crc (unchecked)   */
    put32(z, (unsigned long)len);   /* csize             */
    put32(z, (unsigned long)len);   /* usize             */
    put16(z, (unsigned)strlen(name));
    put16(z, 0);                    /* extra len         */
    bput(z, name, strlen(name));
    bput(z, data, len);

    snprintf(zfiles[nzfiles].name, sizeof zfiles[0].name, "%s", name);
    zfiles[nzfiles].lho = lho;
    zfiles[nzfiles].csize = zfiles[nzfiles].usize = len;
    nzfiles++;
}

static void zip_finish(buf_t *z)
{
    unsigned cd_off = (unsigned)z->len;
    for (int i = 0; i < nzfiles; i++) {
        put32(z, 0x02014b50u);      /* central directory header */
        put16(z, 20); put16(z, 20); /* versions                 */
        put16(z, 0);                /* flags                    */
        put16(z, 0);                /* method: stored           */
        put16(z, 0); put16(z, 0);   /* time/date                */
        put32(z, 0);                /* crc                      */
        put32(z, (unsigned long)zfiles[i].csize);
        put32(z, (unsigned long)zfiles[i].usize);
        put16(z, (unsigned)strlen(zfiles[i].name));
        put16(z, 0); put16(z, 0);   /* extra/comment            */
        put16(z, 0);                /* disk start               */
        put16(z, 0);                /* internal attrs           */
        put32(z, 0);                /* external attrs           */
        put32(z, (unsigned long)zfiles[i].lho);
        bput(z, zfiles[i].name, strlen(zfiles[i].name));
    }
    unsigned cd_size = (unsigned)z->len - cd_off;
    put32(z, 0x06054b50u);          /* EOCD */
    put16(z, 0); put16(z, 0);
    put16(z, (unsigned)nzfiles); put16(z, (unsigned)nzfiles);
    put32(z, cd_size); put32(z, cd_off);
    put16(z, 0);
    nzfiles = 0;
}

/* ── sample packages ────────────────────────────────────────────────
   Built at runtime from short literals (ISO C99 caps string literals
   at 4095 bytes; the full document is longer).

   Two-mode moving spot: dimmer, RGB (per-byte functions), 16-bit
   pan/tilt, gobo wheel w/ named sets, zoom. Extended adds an unknown
   attribute (Fog), a virtual dimmer and a break-2 strobe. The "&"
   exercises entity decoding. */

static const char XML_SPOT_A[] =
"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
"<GDTF DataVersion=\"1.2\">\n"
" <FixtureType Name=\"Spot &quot;X&quot;\" Manufacturer=\"M&amp;M Lights\"\n"
"              FixtureTypeID=\"308EA87D-7164-42DE-8106-A6D273F57A51\">\n"
"  <AttributeDefinitions>\n"
"   <FeatureGroups>\n"
"    <FeatureGroup Name=\"Dim\" Pretty=\"Dimmer\"><Feature Name=\"Dimmer\"/></FeatureGroup>\n"
"    <FeatureGroup Name=\"Clr\" Pretty=\"Color\"><Feature Name=\"ColorAdd\"/></FeatureGroup>\n"
"    <FeatureGroup Name=\"Pos\" Pretty=\"Position\"><Feature Name=\"PanTilt\"/></FeatureGroup>\n"
"    <FeatureGroup Name=\"Gbo\" Pretty=\"Gobo\"><Feature Name=\"Gobo1\"/></FeatureGroup>\n"
"    <FeatureGroup Name=\"Bm\" Pretty=\"Beam\"><Feature Name=\"Zoom\"/></FeatureGroup>\n"
"    <FeatureGroup Name=\"Atm\" Pretty=\"Atmospherics\"><Feature Name=\"Fog\"/></FeatureGroup>\n"
"   </FeatureGroups>\n"
"   <Attributes>\n"
"    <Attribute Name=\"Dimmer\" Feature=\"Dim.Dimmer\"/>\n"
"    <Attribute Name=\"ColorAdd_RGB\" Feature=\"Clr.ColorAdd\"/>\n"
"    <Attribute Name=\"ColorAdd_R\" Feature=\"Clr.ColorAdd\"/>\n"
"    <Attribute Name=\"ColorAdd_G\" Feature=\"Clr.ColorAdd\"/>\n"
"    <Attribute Name=\"ColorAdd_B\" Feature=\"Clr.ColorAdd\"/>\n"
"    <Attribute Name=\"Pan\" Feature=\"Pos.PanTilt\"/>\n"
"    <Attribute Name=\"Tilt\" Feature=\"Pos.PanTilt\"/>\n"
"    <Attribute Name=\"Gobo1\" Feature=\"Gbo.Gobo1\"/>\n"
"    <Attribute Name=\"Zoom\" Feature=\"Bm.Zoom\"/>\n"
"    <Attribute Name=\"Strobe\" Feature=\"Bm.Strobe\"/>\n"
"    <Attribute Name=\"Fog\" Feature=\"Atm.Fog\"/>\n"
"   </Attributes>\n"
"  </AttributeDefinitions>\n"
"  <Wheels><Wheel Name=\"Gobo Wheel\">"
"<Slot Name=\"Open\"/><Slot Name=\"Gobo A\" MediaFileName=\"goboa\"/>"
"</Wheel></Wheels>\n";

static const char XML_SPOT_STD[] =
"  <DMXModes>\n"
"   <DMXMode Name=\"Standard\">\n"
"    <DMXChannels>\n"
"     <DMXChannel Offset=\"1\" Default=\"0/1\"><LogicalChannel Attribute=\"Dimmer\" Master=\"Grand\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Dim\" Default=\"0/1\"/></LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"2,3,4\" Default=\"0/1\"><LogicalChannel Attribute=\"ColorAdd_RGB\">"
"<ChannelFunction Attribute=\"ColorAdd_R\" DMXFrom=\"0/1\" Name=\"Red\" Default=\"0/1\"/>"
"<ChannelFunction Attribute=\"ColorAdd_G\" DMXFrom=\"85/1\" Name=\"Green\" Default=\"0/1\"/>"
"<ChannelFunction Attribute=\"ColorAdd_B\" DMXFrom=\"170/1\" Name=\"Blue\" Default=\"0/1\"/>"
"</LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"5,6\" Default=\"128/1\"><LogicalChannel Attribute=\"Pan\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Pan\" Default=\"128/1\" PhysicalFrom=\"-270\" PhysicalTo=\"270\"/>"
"</LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"7,8\" Default=\"128/1\"><LogicalChannel Attribute=\"Tilt\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Tilt\" Default=\"128/1\"/></LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"9\" Default=\"0/1\"><LogicalChannel Attribute=\"Gobo1\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Gobo 1\" Default=\"0/1\">"
"<ChannelSet Name=\"Open\" DMXFrom=\"0/1\"/>"
"<ChannelSet Name=\"Gobo A\" DMXFrom=\"10/1\"/>"
"<ChannelSet Name=\"Gobo B\" DMXFrom=\"30/1\"/>"
"</ChannelFunction></LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"10\" Default=\"128/1\"><LogicalChannel Attribute=\"Zoom\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Zoom\" Default=\"128/1\"/></LogicalChannel></DMXChannel>\n"
"    </DMXChannels>\n"
"   </DMXMode>\n";

static const char XML_SPOT_EXT[] =
"   <DMXMode Name=\"Extended\">\n"
"    <DMXChannels>\n"
"     <DMXChannel Offset=\"1\" Default=\"0/1\"><LogicalChannel Attribute=\"Dimmer\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Dim\"/></LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"2,3,4\"><LogicalChannel Attribute=\"ColorAdd_RGB\">"
"<ChannelFunction Attribute=\"ColorAdd_R\" DMXFrom=\"0/1\" Name=\"Red\"/>"
"<ChannelFunction Attribute=\"ColorAdd_G\" DMXFrom=\"85/1\" Name=\"Green\"/>"
"<ChannelFunction Attribute=\"ColorAdd_B\" DMXFrom=\"170/1\" Name=\"Blue\"/>"
"</LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"5,6\"><LogicalChannel Attribute=\"Pan\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Pan\" Default=\"128/1\"/></LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"7,8\"><LogicalChannel Attribute=\"Tilt\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Tilt\" Default=\"128/1\"/></LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"None\" Default=\"0/1\"><LogicalChannel Attribute=\"Dimmer\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Virtual Dim\"/></LogicalChannel></DMXChannel>\n"
"     <DMXChannel DMXBreak=\"2\" Offset=\"1\" Default=\"0/1\">"
"<LogicalChannel Attribute=\"Strobe\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Strobe\"/></LogicalChannel></DMXChannel>\n"
"     <DMXChannel Offset=\"11\" Default=\"0/1\"><LogicalChannel Attribute=\"Fog\">"
"<ChannelFunction DMXFrom=\"0/1\" Name=\"Fog\"/></LogicalChannel></DMXChannel>\n"
"    </DMXChannels>\n"
"   </DMXMode>\n"
"  </DMXModes>\n"
" </FixtureType>\n"
"</GDTF>\n";

/* Genuinely malformed: an attribute value whose closing quote never
   comes → the reader reports "unterminated attribute (line N)". */
static const char XML_BAD[] =
"<?xml version=\"1.0\"?>\n<GDTF><FixtureType Name=\"Broken><DMXModes></GDTF>";

/** Bare '&' and unknown entities must pass through without truncation. */
static void test_entity_tolerance(void)
{
    xml_reader_t r;
    static const char doc[] = "<A Name=\"AT&amp;T &amp; Sons &#x26; Co.&#65; b&x;y\">t&amp;t</A>";
    char v[64];
    xml_open(&r, doc, sizeof doc - 1);
    CHECK(xml_next(&r) == XML_START, "ent: start tag");
    CHECK(xml_attr(&r, "Name", v, sizeof v) && !strcmp(v, "AT&T & Sons & Co.A b&x;y"),
          "ent: bare/unknown entities survive verbatim");
    int saw_text = 0;
    while (!saw_text) {
        xml_event_t ev = xml_next(&r);
        if (ev == XML_TEXT) {
            saw_text = 1;
            CHECK(xml_text_copy(&r, v, sizeof v) && !strcmp(v, "t&t"),
                  "ent: text entity decode");
            break;
        }
        if (ev == XML_EOF || ev == XML_ERROR) break;
    }
    CHECK(saw_text, "ent: text event seen");
}

static void make_spot_zip(buf_t *z)
{
    buf_t xml = {0};
    bput(&xml, XML_SPOT_A, sizeof XML_SPOT_A - 1);
    bput(&xml, XML_SPOT_STD, sizeof XML_SPOT_STD - 1);
    bput(&xml, XML_SPOT_EXT, sizeof XML_SPOT_EXT - 1);
    zip_begin(z);
    zip_add(z, "description.xml", (const char *)xml.b, xml.len);
    zip_finish(z);
    free(xml.b);
}

/** A one-file zip with `xml` as description.xml. */
static void make_xml_zip(buf_t *z, const char *xml, size_t len)
{
    zip_begin(z);
    zip_add(z, "description.xml", xml, len);
    zip_finish(z);
}

/* ── helpers ──────────────────────────────────────────────────────── */

static int ft_by_name(const dmx_show_t *S, const char *name)
{
    for (int i = 0; i < S->n_ftypes; i++)
        if (!strcmp(S->ftypes[i].name, name)) return i;
    return -1;
}
static chtype_t *ct_by_name(dmx_show_t *S, const char *name)
{
    for (int i = 0; i < S->n_chtypes; i++)
        if (!strcasecmp(S->chtypes[i].name, name)) return &S->chtypes[i];
    return NULL;
}
static fam_t *fam_by_name(dmx_show_t *S, const char *name)
{
    for (int i = 0; i < S->n_families; i++)
        if (!strcasecmp(S->families[i].name, name)) return &S->families[i];
    return NULL;
}
/** First channel slot at DMX address `addr` (16-bit slots own two
    addresses but appear once). */
static ft_chan_t *chan_at(dmx_show_t *S, int fi, int addr)
{
    ft_t *ft = &S->ftypes[fi];
    for (int k = 0; k < ft->n_chans; k++)
        if (ft->chans[k].dmx_channel == addr) return &ft->chans[k];
    return NULL;
}

/* ── tests ────────────────────────────────────────────────────────── */

static void test_full_import(void)
{
    dmx_show_t *S = dmx_show_create();
    buf_t z = {0};
    make_spot_zip(&z);

    gdtf_import_result_t res;
    char err[GDTF_IMP_ERR_CAP];
    int rc = gdtf_import(S, z.b, z.len, NULL, &res, err, sizeof err);
    if (rc != 0) fprintf(stderr, "  (import err: %s)\n", err);
    CHECK(rc == 0, "spot: import ok");
    CHECK(!strcmp(res.manufacturer, "M&M Lights"), "spot: manufacturer entity-decoded");
    CHECK(!strcmp(res.fixture, "Spot \"X\""), "spot: fixture entity-decoded");
    CHECK(res.n_types == 2, "spot: both modes imported");

    /* ── Standard mode ── */
    int fi = ft_by_name(S, "M&M Lights Spot \"X\" Standard");
    CHECK(fi >= 0, "spot: standard type exists (named, multi-mode suffix)");
    if (fi >= 0) {
        ft_t *ft = &S->ftypes[fi];
        CHECK(ft->n_chans == 8, "spot: 8 slots (dim, rgb, 2x16bit PT, gobo, zoom)");
        chtype_t *ct;
        ft_chan_t *c;

        c = chan_at(S, fi, 1);
        ct = ct_by_name(S, "intensity");
        CHECK(c && ct && c->channel_type == ct->id && c->res == DMX_RES_8BIT &&
              c->default_value == 0.0f, "spot: ch1 = intensity 8-bit");
        CHECK(fam_by_name(S, "Dimmers") && fam_by_name(S, "Dimmers")->react_gm == 1,
              "spot: Dimmers family reacts to GM");

        ct = ct_by_name(S, "red");
        c = chan_at(S, fi, 2);
        CHECK(c && ct && c->channel_type == ct->id && c->res == DMX_RES_8BIT,
              "spot: ch2 = red (RGB split)");
        ct = ct_by_name(S, "green");
        c = chan_at(S, fi, 3);
        CHECK(c && ct && c->channel_type == ct->id, "spot: ch3 = green");
        ct = ct_by_name(S, "blue");
        c = chan_at(S, fi, 4);
        CHECK(c && ct && c->channel_type == ct->id, "spot: ch4 = blue");

        ct = ct_by_name(S, "pan");
        c = chan_at(S, fi, 5);
        CHECK(c && ct && c->channel_type == ct->id && c->res == DMX_RES_16BIT,
              "spot: ch5 = pan 16-bit (2-offset, single function)");
        CHECK(c && c->default_value > 0.501f && c->default_value < 0.503f,
              "spot: pan default 128/255");

        ct = ct_by_name(S, "tilt");
        c = chan_at(S, fi, 7);
        CHECK(c && ct && c->channel_type == ct->id && c->res == DMX_RES_16BIT,
              "spot: ch7 = tilt 16-bit");

        ct = ct_by_name(S, "gobo1");
        c = chan_at(S, fi, 9);
        CHECK(c && ct && c->channel_type == ct->id, "spot: ch9 = gobo1");
        CHECK(ct && fam_by_name(S, "Gobos") && ct->family == fam_by_name(S, "Gobos")->id,
              "spot: gobo1 in Gobos family");
        CHECK(ft->n_gobos == 3, "spot: 3 named ChannelSets became gobo slots");
        CHECK(ft->n_gobos >= 3 && !strcmp(ft->gobos[0].name, "Open") &&
              !strcmp(ft->gobos[2].name, "Gobo B"), "spot: gobo slot names in order");

        ct = ct_by_name(S, "zoom");
        c = chan_at(S, fi, 10);
        CHECK(c && ct && c->channel_type == ct->id, "spot: ch10 = zoom (Beams family)");
        CHECK(fam_by_name(S, "Beams") != NULL, "spot: Beams family created");
    }

    /* ── Extended mode: fallback family + warnings ── */
    fi = ft_by_name(S, "M&M Lights Spot \"X\" Extended");
    CHECK(fi >= 0, "spot: extended type exists");
    if (fi >= 0) {
        ft_t *ft = &S->ftypes[fi];
        CHECK(ft->n_chans == 7,
              "extended: 7 slots (dim + rgb + 2x16bit + fog; break2/virtual skipped)");
        chtype_t *ct = ct_by_name(S, "fog");
        CHECK(ct != NULL, "extended: unknown attribute 'Fog' got a channel type");
        if (ct) {
            CHECK(fam_by_name(S, "Atmospherics") &&
                  !strcmp(fam_by_name(S, "Atmospherics")->name, "Atmospherics"),
                  "extended: fallback family = feature-group pretty name");
            CHECK(ct->blend == DMX_BLEND_LTP && !ct->react_gm,
                  "extended: fallback blend LTP, no GM");
        }
        CHECK(ct_by_name(S, "strobe") == NULL, "extended: break-2 strobe NOT imported");
    }

    CHECK(res.n_warnings >= 2, "spot: break-2 + virtual warnings recorded");

    /* compile + tick the imported model (engine accepts it) */
    dmx_id_t fid = dmx_show_add_fixture(S, 1, "Spot 1",
                                        res.types[0].ft_id, 1, 1);
    CHECK(fid == 1, "spot: patch one fixture");
    dmx_show_engine_t *se = dmx_show_compile(S);
    CHECK(se != NULL, "spot: compiled");
    if (se) {
        dmx_show_tick(se, 22727u);
        uint8_t wire[512];
        CHECK(dmx_show_wire_u8(se, 1, wire) == 0, "spot: universe 1 readable");
        CHECK(wire[0] == 0 && wire[4] == 128,
              "spot: home values on the wire (dim 0, pan coarse 128)");
        dmx_show_engine_destroy(se);
    }
    free(z.b);
    dmx_show_destroy(S);
}

static void test_reuses_existing_channel_types(void)
{
    dmx_show_t *S = dmx_show_create();
    /* pre-seed like the golden show */
    dmx_show_add_family(S, 1, "Dimmers", DMX_BLEND_HTP, 1);
    dmx_show_add_family(S, 2, "Color", DMX_BLEND_LTP, 0);
    dmx_show_add_family(S, 3, "Position", DMX_BLEND_LTP, 0);
    dmx_show_add_channel_type(S, 1, 1, "intensity", DMX_BLEND_HTP, 1, 0.0f);
    dmx_show_add_channel_type(S, 2, 2, "red", DMX_BLEND_LTP, 0, 0.0f);
    dmx_show_add_channel_type(S, 3, 2, "green", DMX_BLEND_LTP, 0, 0.0f);
    dmx_show_add_channel_type(S, 4, 2, "blue", DMX_BLEND_LTP, 0, 0.0f);
    dmx_show_add_channel_type(S, 5, 3, "pan", DMX_BLEND_LTP, 0, 0.5f);
    dmx_show_add_channel_type(S, 6, 3, "tilt", DMX_BLEND_LTP, 0, 0.5f);
    int n_ct_before = S->n_chtypes;

    buf_t z = {0};
    make_spot_zip(&z);
    gdtf_import_result_t res;
    char err[GDTF_IMP_ERR_CAP];
    int rc = gdtf_import(S, z.b, z.len, "Standard", &res, err, sizeof err);
    CHECK(rc == 0, "reuse: filtered import ok");
    CHECK(res.n_types == 1, "reuse: only the requested mode");
    CHECK(res.types[0].ft_id == 1, "reuse: next-free fixture-type id");
    CHECK(strstr(res.types[0].name, "Standard") != NULL,
          "reuse: explicit mode keeps the suffix");

    /* known attributes reused ids 1..6; only gobo1 + zoom are new */
    CHECK(S->n_chtypes == n_ct_before + 2, "reuse: exactly gobo1 + zoom added");
    chtype_t *pan = ct_by_name(S, "pan");
    ft_chan_t *c = chan_at(S, S->n_ftypes - 1, 5);
    CHECK(c && c->channel_type == 5 && pan && pan->id == 5,
          "reuse: pan maps to existing ct 5");

    free(z.b);
    dmx_show_destroy(S);
}

static void test_errors(void)
{
    dmx_show_t *S = dmx_show_create();

    /* not a zip at all */
    gdtf_import_result_t res;
    char err[GDTF_IMP_ERR_CAP];
    CHECK(gdtf_import(S, (const unsigned char *)"garbage!", 8, NULL,
                      &res, err, sizeof err) < 0,
          "err: non-zip body rejected");
    CHECK(strstr(err, "description.xml") != NULL, "err: message names the problem");

    /* zip without description.xml */
    buf_t z = {0};
    zip_begin(&z);
    zip_add(&z, "other.txt", "hi", 2);
    zip_finish(&z);
    CHECK(gdtf_import(S, z.b, z.len, NULL, &res, err, sizeof err) < 0,
          "err: missing description.xml rejected");
    free(z.b);
    memset(&z, 0, sizeof z);   /* zip_add would reuse the freed buffer */

    /* malformed XML reports the offending location */
    make_xml_zip(&z, XML_BAD, sizeof XML_BAD - 1);
    CHECK(gdtf_import(S, z.b, z.len, NULL, &res, err, sizeof err) < 0,
          "err: malformed XML rejected");
    CHECK(strstr(err, "line") != NULL, "err: XML error carries a line number");
    free(z.b);
    memset(&z, 0, sizeof z);

    /* valid XML but no modes */
    static const char XML_EMPTY[] =
        "<GDTF><FixtureType Name=\"E\" Manufacturer=\"M\"></FixtureType></GDTF>";
    make_xml_zip(&z, XML_EMPTY, sizeof XML_EMPTY - 1);
    CHECK(gdtf_import(S, z.b, z.len, NULL, &res, err, sizeof err) < 0,
          "err: no-DMXMode package rejected");
    CHECK(strstr(err, "no DMXMode") != NULL, "err: explains nothing was imported");
    free(z.b);
    memset(&z, 0, sizeof z);

    /* unknown mode filter */
    make_spot_zip(&z);
    CHECK(gdtf_import(S, z.b, z.len, "Turbo", &res, err, sizeof err) < 0,
          "err: unknown mode filter rejected");
    free(z.b);

    dmx_show_destroy(S);
}

int main(void)
{
    test_full_import();
    test_reuses_existing_channel_types();
    test_errors();
    test_entity_tolerance();
    printf(g_fails ? "test_gdtf: %d FAILURES\n" : "test_gdtf: all ok\n", g_fails);
    return g_fails;
}

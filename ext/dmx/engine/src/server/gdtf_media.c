/* gdtf_media.c — see gdtf_media.h.
 *
 * ZIP reading lives in zipread.{c,h} (shared with the fixture importer,
 * todo/02). This module keeps the targeted description.xml tag/attribute
 * scan — artwork only, no full parse. */
#include "gdtf_media.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "zipread.h"

typedef zip_entry_t entry_t;
#define entry_free zip_entry_free

/* ── tiny XML attribute scanning ───────────────────────────────────── */

static void xml_decode(const char *in, char *out, size_t cap)
{
    size_t n = 0;
    for (const char *p = in; *p && n < cap - 1; p++) {
        if (*p != '&') { out[n++] = *p; continue; }
        static const struct { const char *ent; char ch; } ents[] = {
            { "amp;", '&' }, { "lt;", '<' }, { "gt;", '>' },
            { "quot;", '"' }, { "apos;", '\'' }, { NULL, 0 },
        };
        int done = 0;
        for (int i = 0; ents[i].ent && !done; i++) {
            size_t le = strlen(ents[i].ent);
            if (!strncmp(p + 1, ents[i].ent, le)) {
                out[n++] = ents[i].ch;
                p += le;
                done = 1;
            }
        }
        if (!done) out[n++] = '&';
    }
    out[n] = '\0';
}

/** Read attr `attr`'s value from a tag's source text [tag_start, tag_end).
 *  Returns 1 + value in `out` when present, else 0. */
static int tag_attr(const char *start, const char *end,
                    const char *attr, char *out, size_t cap)
{
    char pat[40];
    snprintf(pat, sizeof pat, "%s=\"", attr);
    for (const char *p = start; p + strlen(pat) <= end; p++) {
        /* match case-insensitively — GDTF writers vary ("MediaFileName"
           is specified, but robustness costs nothing here) */
        int hit = 1;
        for (size_t k = 0; pat[k]; k++) {
            char a = p[k], b = pat[k];
            if (a >= 'A' && a <= 'Z') a = (char)(a - 'A' + 'a');
            if (b >= 'A' && b <= 'Z') b = (char)(b - 'A' + 'a');
            if (a != b) { hit = 0; break; }
        }
        if (!hit) continue;
        const char *v = p + strlen(pat);
        const char *ve = v;
        while (ve < end && *ve != '"') ve++;
        if (ve >= end) return 0;
        char raw[GDTF_NAME_CAP * 2];
        size_t vr = (size_t)(ve - v);
        if (vr >= sizeof raw) vr = sizeof raw - 1;
        memcpy(raw, v, vr);
        raw[vr] = '\0';
        xml_decode(raw, out, cap);
        return 1;
    }
    return 0;
}

int gdtf_extract_media(const unsigned char *buf, size_t len,
                       const char *prefix,
                       gdtf_media_result_t *out,
                       char *err, size_t errcap)
{
    memset(out, 0, sizeof *out);
    if (errcap) err[0] = '\0';

    entry_t xml;
    if (zip_read_entry(buf, len, "description.xml", &xml) < 0) {
        snprintf(err, errcap, "no description.xml in package");
        return -1;
    }

    /* ── FixtureType header attributes ──
       Also resolves the effective namespace: an empty `prefix` derives
       one from the package itself ("{manufacturer}-{fixture}"), so the
       HTTP endpoint never has to know the fixture's name up front. */
    char pfx[GDTF_NAME_CAP * 2];
    snprintf(pfx, sizeof pfx, "%s", prefix ? prefix : "");
    const char *doc = (const char *)xml.data;
    size_t dlen = xml.len;
    const char *ft_tag = NULL;
    for (size_t k = 0; k + 12 < dlen; k++)
        if ((ft_tag = strstr(doc + k, "<FixtureType")) != NULL) break;
    if (ft_tag) {
        const char *ft_end = strchr(ft_tag, '>');
        if (ft_end && (size_t)(ft_end - doc) < dlen) {
            char v[GDTF_NAME_CAP];
            if (tag_attr(ft_tag, ft_end, "Manufacturer", v, sizeof v))
                snprintf(out->manufacturer, sizeof out->manufacturer, "%s", v);
            if (tag_attr(ft_tag, ft_end, "Name", v, sizeof v))
                snprintf(out->fixture, sizeof out->fixture, "%s", v);
            if (!pfx[0]) {
                snprintf(pfx, sizeof pfx, "%s-%s",
                         out->manufacturer[0] ? out->manufacturer : "gdtf",
                         out->fixture[0] ? out->fixture : "media");
            }

            /* Thumbnail: extension-less root file — try png/svg/jpg */
            char thumb[GDTF_NAME_CAP];
            if (tag_attr(ft_tag, ft_end, "Thumbnail", thumb, sizeof thumb) &&
                thumb[0]) {
                static const char *exts[] = { ".png", ".svg", ".jpg", NULL };
                for (int i = 0; exts[i]; i++) {
                    char zpath[GDTF_NAME_CAP + 8];
                    snprintf(zpath, sizeof zpath, "%s%s", thumb, exts[i]);
                    entry_t img;
                    if (zip_read_entry(buf, len, zpath, &img) == 0) {
                        media_save_prefixed(pfx, zpath,
                                            (const char *)img.data, img.len,
                                            out->thumbnail, sizeof out->thumbnail);
                        entry_free(&img);
                        break;
                    }
                }
            }
        }
    }

    /* ── wheels → slots ── */
    const char *wheels = strstr(doc, "<Wheels");
    const char *wheels_end = wheels ? strstr(wheels, "</Wheels>") : NULL;
    if (wheels && wheels_end && (size_t)(wheels_end - doc) < dlen) {
        const char *wp = wheels;
        while (out->n_wheels < GDTF_MAX_WHEELS) {
            const char *wheel = strstr(wp, "<Wheel ");
            if (!wheel || wheel >= wheels_end) break;
            const char *wheel_end = strstr(wheel, "</Wheel>");
            if (!wheel_end || wheel_end > wheels_end) wheel_end = wheels_end;
            char wname[GDTF_NAME_CAP];
            if (!tag_attr(wheel, wheel + 120, "Name", wname, sizeof wname))
                wname[0] = '\0';
            gdtf_wheel_t *w = &out->wheels[out->n_wheels++];
            snprintf(w->name, sizeof w->name, "%s", wname);

            const char *sp = wheel;
            while (w->n_slots < GDTF_MAX_SLOTS) {
                const char *slot = NULL;
                const char *a = strstr(sp, "<Slot "), *b = strstr(sp, "<WheelSlot");
                if (a && (!b || a < b)) slot = a; else slot = b;
                if (!slot || slot >= wheel_end) break;
                const char *slot_end = strchr(slot, '>');
                if (!slot_end || slot_end > wheel_end) slot_end = wheel_end;

                char sname[GDTF_NAME_CAP], media[GDTF_NAME_CAP];
                sname[0] = media[0] = '\0';
                tag_attr(slot, slot_end, "Name", sname, sizeof sname);
                tag_attr(slot, slot_end, "MediaFileName", media, sizeof media);

                gdtf_slot_t *dst = &w->slots[w->n_slots];
                snprintf(dst->name, sizeof dst->name, "%s", sname);
                if (media[0]) {
                    char zpath[GDTF_NAME_CAP * 2 + 16];
                    snprintf(zpath, sizeof zpath, "wheels/%s.png", media);
                    entry_t img;
                    if (zip_read_entry(buf, len, zpath, &img) == 0) {
                        char fname[GDTF_NAME_CAP * 2 + 16];
                        snprintf(fname, sizeof fname, "%s-%s-%s.png",
                                 wname, sname, media);
                        media_save_prefixed(pfx, fname,
                                            (const char *)img.data, img.len,
                                            dst->url, sizeof dst->url);
                        entry_free(&img);
                    } else {
                        /* spec stores PNG only, but accept what's there */
                        snprintf(dst->url, sizeof dst->url, "");
                    }
                }
                w->n_slots++;
                sp = slot_end;
            }
            wp = wheel_end + 1;
        }
    }

    entry_free(&xml);
    return 0;
}

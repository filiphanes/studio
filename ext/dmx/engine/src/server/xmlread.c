/* xmlread.c — see xmlread.h.
 *
 * All scanning is bounded by r->end — GDTF entries arrive from puff as
 * malloc'd (not NUL-terminated) buffers, so nothing here may rely on
 * string termination or use strstr. */
#include "xmlread.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void xml_open(xml_reader_t *r, const char *buf, size_t len)
{
    memset(r, 0, sizeof *r);
    r->p = buf;
    r->end = buf + len;
    r->line = 1;
    r->attrs_s = r->attrs_e = buf;
}

static const char *find(const char *from, const char *end, const char *pat)
{
    size_t pl = strlen(pat);
    if (pl == 0 || from > end) return NULL;
    for (; from + pl <= end; from++)
        if (*from == pat[0] && memcmp(from, pat, pl) == 0) return from;
    return NULL;
}

static xml_event_t err(xml_reader_t *r, const char *msg)
{
    snprintf(r->err, sizeof r->err, "%s (line %ld)", msg, r->line);
    return XML_ERROR;
}

/** Entity-decode [in, in_end) into out (NUL-terminated). Handles the
 *  five predefined entities plus decimal/hex character references
 *  (&#NN; / &#xNN;, UTF-8 encoded above 127). Returns 1 when the whole
 *  payload fit, 0 on truncation (out still holds a valid prefix). */
static int decode(const char *in, const char *in_end, char *out, size_t cap)
{
    size_t n = 0;
    if (!cap) return 0;
    while (in < in_end) {
        if (*in != '&') {
            if (n >= cap - 1) break;
            out[n++] = *in++;
            continue;
        }
        const char *semi = memchr(in, ';', (size_t)(in_end - in));
        size_t elen = semi ? (size_t)(semi - in) - 1 : 0;
        unsigned u = 0;
        int known = 0;
        if (semi && elen >= 2 && elen <= 10) {
            if (in[1] == '#' && (in[2] == 'x' || in[2] == 'X')) {
                long v = strtol(in + 3, NULL, 16);
                if (v > 0 && v < 0x10000) { u = (unsigned)v; known = 1; }
            } else if (in[1] == '#') {
                long v = strtol(in + 2, NULL, 10);
                if (v > 0 && v < 0x10000) { u = (unsigned)v; known = 1; }
            } else if (elen == 3 && !memcmp(in + 1, "amp", 3))  { u = '&';  known = 1; }
            else if (elen == 2 && !memcmp(in + 1, "lt", 2))     { u = '<';  known = 1; }
            else if (elen == 2 && !memcmp(in + 1, "gt", 2))     { u = '>',  known = 1; }
            else if (elen == 4 && !memcmp(in + 1, "quot", 4))   { u = '"';  known = 1; }
            else if (elen == 4 && !memcmp(in + 1, "apos", 4))   { u = '\''; known = 1; }
        }
        if (known) {
            char tmp[4];
            size_t k = 0;
            if (u < 0x80) tmp[k++] = (char)u;
            else if (u < 0x800) {
                tmp[k++] = (char)(0xC0 | (u >> 6));
                tmp[k++] = (char)(0x80 | (u & 0x3F));
            } else {
                tmp[k++] = (char)(0xE0 | (u >> 12));
                tmp[k++] = (char)(0x80 | ((u >> 6) & 0x3F));
                tmp[k++] = (char)(0x80 | (u & 0x3F));
            }
            for (size_t i = 0; i < k; i++) {
                if (n >= cap - 1) break;
                out[n++] = tmp[i];
            }
        } else {
            /* unknown entity or bare '&': pass the '&' through and
               rescan from the next character ("AT&T" stays intact) */
            if (n >= cap - 1) break;
            out[n++] = '&';
            in++;
            continue;
        }
        in = semi + 1;
    }
    out[n] = '\0';
    return n < cap - 1;
}

int xml_attr(const xml_reader_t *r, const char *name, char *out, size_t cap)
{
    size_t nl = strlen(name);
    for (const char *p = r->attrs_s; p < r->attrs_e;) {
        while (p < r->attrs_e && (*p == ' ' || *p == '\t' || *p == '\n' || *p == '\r')) p++;
        if (p >= r->attrs_e) break;
        const char *ns = p;
        while (p < r->attrs_e && *p != '=' &&
               *p != ' ' && *p != '\t' && *p != '\n' && *p != '\r') p++;
        if (p >= r->attrs_e) break;
        int hit = ((size_t)(p - ns) == nl) && !strncasecmp(ns, name, nl);
        while (p < r->attrs_e && (*p == ' ' || *p == '\t')) p++;      /* ws around '=' */
        if (p >= r->attrs_e || *p != '=') continue;
        p++;
        while (p < r->attrs_e && (*p == ' ' || *p == '\t')) p++;
        if (p >= r->attrs_e || (*p != '"' && *p != '\'')) continue;
        char q = *p++;
        const char *vs = p;
        while (p < r->attrs_e && *p != q) p++;
        const char *ve = p;                       /* exclusive */
        if (p < r->attrs_e) p++;                  /* past closing quote */
        if (hit) return decode(vs, ve, out, cap);
    }
    return 0;
}

int xml_text_copy(const xml_reader_t *r, char *out, size_t cap)
{
    return decode(r->text, r->text + r->text_len, out, cap);
}

void xml_skip_element(xml_reader_t *r)
{
    int depth = 0;
    xml_event_t ev;
    while ((ev = xml_next(r)) != XML_EOF) {
        if (ev == XML_ERROR) return;
        if (ev != XML_START && ev != XML_END) continue;
        depth += (ev == XML_START) ? 1 : -1;
        if (depth <= 0) return;                   /* matched the opener */
    }
}

xml_event_t xml_next(xml_reader_t *r)
{
    r->self_closed = 0;

    /* pending END of a self-closing START fires first */
    if (r->_pending_end) {
        r->_pending_end = 0;
        return XML_END;
    }

    if (r->p >= r->end) return XML_EOF;

    if (*r->p != '<') {
        r->text = r->p;
        while (r->p < r->end && *r->p != '<') {
            if (*r->p == '\n') r->line++;
            r->p++;
        }
        r->text_len = (size_t)(r->p - r->text);
        return XML_TEXT;
    }

    r->p++;                                       /* past '<' */
    if (r->p >= r->end) return err(r, "truncated tag");

    if (*r->p == '!') {
        r->p++;
        if (r->end - r->p >= 7 && !strncmp(r->p, "[CDATA[", 7)) {
            r->p += 7;
            r->text = r->p;
            const char *e = find(r->p, r->end, "]]>");
            if (!e) return err(r, "unterminated CDATA");
            r->text_len = (size_t)(e - r->text);
            r->p = e + 3;
            /* CDATA is literal; decode() leaves it untouched anyway but
               callers may want the distinction — none today. */
            return XML_TEXT;
        }
        /* comment <!--…--> / DOCTYPE <!…> — both close with '>'; comments
           may contain '>', so hunt the real terminators */
        const char *comment = "-->";
        const char *e = find(r->p, r->end, comment);
        const char *gt = memchr(r->p, '>', (size_t)(r->end - r->p));
        if (e) {
            for (; r->p <= e; r->p++) if (*r->p == '\n') r->line++;
        } else if (gt) {
            for (; r->p <= gt; r->p++) if (*r->p == '\n') r->line++;
        } else {
            return err(r, "unterminated comment/decl");
        }
        return xml_next(r);                       /* transparent */
    }
    if (*r->p == '?') {
        r->p++;
        const char *e = find(r->p, r->end, "?>");
        if (!e) return err(r, "unterminated declaration");
        for (; r->p <= e; r->p++) if (*r->p == '\n') r->line++;
        return xml_next(r);
    }

    if (*r->p == '/') {
        r->p++;
        const char *ns = r->p;
        while (r->p < r->end && *r->p != '>') r->p++;
        if (r->p >= r->end) return err(r, "unterminated end tag");
        const char *ne = r->p;
        while (ne > ns && (ne[-1] == ' ' || ne[-1] == '\t' || ne[-1] == '\n' || ne[-1] == '\r'))
            ne--;
        r->tag = ns;
        r->tag_len = (size_t)(ne - ns);
        r->p++;                                   /* past '>' */
        return XML_END;
    }

    /* start tag */
    const char *ns = r->p;
    while (r->p < r->end && *r->p != '>' &&
           !(r->p[0] == '/' && r->p + 1 < r->end && r->p[1] == '>') &&
           *r->p != ' ' && *r->p != '\t' && *r->p != '\n' && *r->p != '\r') r->p++;
    if (r->p >= r->end) return err(r, "unterminated start tag");
    r->tag = ns;
    r->tag_len = (size_t)(r->p - ns);
    r->attrs_s = r->p;

    int closed = 0;
    for (;;) {
        while (r->p < r->end && *r->p != '>' &&
               !(r->p[0] == '/' && r->p + 1 < r->end && r->p[1] == '>')) {
            if (*r->p == '"') {
                r->p++;
                while (r->p < r->end && *r->p != '"') {
                    if (*r->p == '\n') r->line++;
                    r->p++;
                }
                if (r->p >= r->end) return err(r, "unterminated attribute");
            } else if (*r->p == '\'') {
                r->p++;
                while (r->p < r->end && *r->p != '\'') {
                    if (*r->p == '\n') r->line++;
                    r->p++;
                }
                if (r->p >= r->end) return err(r, "unterminated attribute");
            }
            if (*r->p == '\n') r->line++;
            r->p++;
        }
        if (r->p >= r->end) return err(r, "unterminated start tag");
        if (r->p[0] == '/') closed = 1;
        break;
    }
    r->attrs_e = r->p;
    r->self_closed = closed;
    if (closed) r->_pending_end = 1;
    r->p += closed ? 2 : 1;                       /* past '/>' or '>' */
    return XML_START;
}

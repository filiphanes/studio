/* xmlread.h — a minimal XML pull parser (first-party, ~200 lines).
 *
 * Scope (and deliberately nothing more): well-formed tag/attribute/
 * text streams as written by GDTF description.xml files —
 *   · start tags (with attributes), end tags, self-closing tags
 *   · character entities in attribute values and text (&amp; &lt;
 *     &gt; &quot; &apos; &#NN; &#xNN;)
 *   · comments <!--…-->, declarations/PIs <?…?> and CDATA blocks
 *     (surfaced as text without entity decoding)
 * No namespaces (GDTF files don't use them — tags are matched by
 * local name), no DTDs, no validation. Malformed input fails softly:
 * the reader reports an error position so callers can say WHERE an
 * import went wrong.
 *
 * Pull API: loop `while ((ev = xml_next(&r)) != XML_EOF)`; between a
 * XML_START and its matching XML_END, xml_tag()/xml_attr() describe
 * the open element. */
#ifndef DMX_SERVER_XMLREAD_H
#define DMX_SERVER_XMLREAD_H

#include <stddef.h>

typedef enum {
    XML_START = 0,      /* start tag (self-closing tags too — the       */
    XML_END,            /*   reader auto-closes them on the next call)  */
    XML_TEXT,           /* character data (xml_text())                  */
    XML_ERROR,
    XML_EOF
} xml_event_t;

typedef struct {
    const char *p;               /* cursor                      */
    const char *end;             /* one past the last byte      */
    const char *tag;             /* current tag name (START/END)*/
    size_t tag_len;
    const char *attrs_s;         /* raw attrs region of the     */
    const char *attrs_e;         /*   current START tag         */
    int self_closed;             /* last START was <a/>         */
    const char *text;            /* current TEXT payload        */
    size_t text_len;
    long line;                   /* 1-based error location      */
    char err[96];                /* message at XML_ERROR        */
    int _pending_end;            /* self-closed START owes an END */
} xml_reader_t;

void xml_open(xml_reader_t *r, const char *buf, size_t len);
xml_event_t xml_next(xml_reader_t *r);

/** Current START tag's attribute value, entity-decoded into `out`
 *  (NUL-terminated). Returns 1 when present, 0 when absent/too long. */
int xml_attr(const xml_reader_t *r, const char *name, char *out, size_t cap);

/* Convenience: current TEXT event decoded into `out`. Same return. */
int xml_text_copy(const xml_reader_t *r, char *out, size_t cap);

/* Skip to the current element's matching END tag (call while on a
 * START); nested same-name elements are counted. The next xml_next()
 * yields that END. Useful for skipping whole collects. */
void xml_skip_element(xml_reader_t *r);

#endif /* DMX_SERVER_XMLREAD_H */

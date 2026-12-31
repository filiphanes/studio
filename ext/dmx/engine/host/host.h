/* host.h — dmx-host: the studio backend of the DMX extension.
 *
 * One process, one zenoh-pico client session to the hub's router. Zenoh
 * callbacks (queries, the shutdown key) only enqueue events; the main thread
 * owns the show and does everything else in order: set requests (validate,
 * apply, write, reply), commands and queries, the engine tick and the
 * Art-Net/sACN output. Every dmx/ key is written by this process alone
 * (docs/MESH.md "Rule 1"), and held/dmx/ beside them: the stored keys are read
 * once at startup, and every other client changes one with a request on
 * set/dmx/<key>.
 *
 * It is the engine only: it touches no file. Show files and GDTF import are
 * the dmx-files extension's (a Node backend on the agents), which reads and
 * writes the dmx/ records like any client. Threads, locks and clocks come
 * from zenoh-pico's platform layer, so the same code builds wherever
 * zenoh-pico does (Unix, ESP-IDF, FreeRTOS).
 *
 *   main.c      env, session, declarations, the event queue, the loop, outputs
 *   kv.c        the KV cache, own writes (timestamped puts/deletes), the hub
 *               clock, events, requests
 *   lead.c      which of the show's engines runs: the liveliness tokens and the election
 *   schema.c    the manifest's property schemas: matching, validation
 *   records.c   KV keys ↔ the show model: records, live keys, cascades, live/status outputs
 *   holds.c     held values: the show's playbacks, and what they make of the levels and the cues
 *   formula.c   the formula language of a held value (formula.h)
 *   commands.c  set/dmx/<key>, set/held/dmx/<key>, dmx/@program and dmx/@command/<id>
 */
#ifndef DMX_HOST_H
#define DMX_HOST_H

#include <stdint.h>
#include <stddef.h>
#include <zenoh-pico.h>

#include "tree.h"
#include "dmx_show_internal.h"
#include "yyjson.h"

/* ── the KV cache: every dmx/ key this process knows ───────────────── */
typedef struct entry {
    char       *key;       /* KV key without the prefix ("dmx/fixture/5") */
    yyjson_doc *doc;       /* the validated, normalized value (NULL: not JSON) */
    uint64_t    rev;       /* revision (NTP64) of the value                */
    int         output;    /* a read-only output this process writes       */
    uint64_t    stored;    /* the storage's revision of it, 0 for none (compare_stored)   */
    int         missed;    /* reads in a row that did not find it, though it had been put */
    struct entry *next;
} entry_t;

entry_t *kv_find(const char *key);
void     kv_init(void);                       /* before any other kv_ call */
entry_t *kv_set(const char *key, yyjson_doc *doc, uint64_t rev); /* takes doc */
/* An entry's value as JSON text (malloc'd), "null" without one. */
char    *kv_json(const entry_t *e);
void     kv_forget(const char *key);
/* Visit every entry whose key starts with `prefix` (safe against kv_forget
   of the visited entry). */
void     kv_each(const char *prefix, void (*fn)(entry_t *e, void *arg), void *arg);
/* Collect the keys under `prefix` (malloc'd array of strdup'd keys). */
int      kv_keys(const char *prefix, char ***out);
void     kv_free_keys(char **keys, int n);

/* Own writes: timestamped by this process's hybrid logical clock on the
   show clock, so a key's revisions come from one monotonic source. The
   value is stored as this process's (and applied by the caller beforehand).
   Both return the write's revision. */
uint64_t kv_put_own(const char *key, const char *json);
uint64_t kv_delete_own(const char *key);
/* The same with the time a write had (rev): a storage that has a newer one keeps that. */
void     kv_put_again(const entry_t *e);
void     kv_delete_again(const char *key, uint64_t rev);
/* Keys not held: the revision up to which they are known not to be (deleted here, or not taken at the start); 0: unknown. */
void     kv_gone(const char *key, uint64_t rev);
uint64_t kv_gone_rev(const char *key);
void     kv_note_rev(uint64_t rev);           /* advance the HLC */

/* event/dmx/<name>: { level, message, code, address, time } */
void     emit_event(const char *level, const char *code, const char *address, const char *fmt, ...);
#define  ERR_EVENT(code, address, ...) emit_event("error", code, address, __VA_ARGS__)

/* A blocking request (z_get) answered by a studio service: the first
   reply. Returns 0 and the reply JSON doc (caller frees) or -1 with the
   message of an error reply / timeout. */
int      bus_request(const char *key, const char *json, int timeout_ms,
                     yyjson_doc **out, char *err, size_t errcap);
void     bus_publish(const char *key, const char *json);

/* The hub clock (ms since the epoch, a float with µs precision), sampled
   NTP-style from clock/time (the elected hub, docs/MESH.md "Clock"). */
double   hub_now_ms(void);
void     hub_clock_sample(int burst, int timeout_ms);
int64_t  mono_us(void);

/* ── lead.c ─────────────────────────────────────────────────────────── */
/* What the liveliness tokens say now. */
typedef struct {
    int      settled;          /* nothing has changed for a moment: a decision may rest on the rest */
    int      linked;           /* the router knows this engine: without it, the others' tokens are unknown */
    int      hub;              /* a hub with its storages up is there */
    int      leads;            /* linked, and this engine is the elected one */
    int      others;           /* the other engines of the show, running or standing by */
    char     best[96];         /* the elected engine's token */
    char     running[64];      /* another engine that runs (its service token), "" when there is none */
    unsigned drops;            /* grows when the link to the hub is lost */
    unsigned gone;             /* grows when a hub goes, and with the link: what its storages were answering then is not whole */
    unsigned ran;              /* grows when another engine is seen running */
    unsigned news;             /* grows when a hub appears or another engine that ran stops: time to write the keys again */
} lead_t;
/* Follows the tokens and declares this engine's own one. */
int      lead_start(z_owned_liveliness_token_t *token);
void     lead_view(lead_t *v);
int      lead_link_open(void);  /* 0: the hub has closed the link, which `linked` says up to 10 s later */

/* ── schema.c ───────────────────────────────────────────────────────── */
typedef struct {
    yyjson_val *schema;        /* NULL: not a declared key */
    int         read_only;
    int         persist;       /* 0: "persist": false */
} prop_t;
/* manifest.json as the build found it (Makefile), for an engine that no agent started. */
extern const char BUILTIN_MANIFEST[];
/* The manifest's text (`path` names it in errors). */
int  schema_load(const char *path, const char *json, size_t len, char *err, size_t errcap);
prop_t schema_prop(const char *key);
/* A command's input schema (NULL: none). */
yyjson_val *schema_command_input(const char *id);
/* Validate `val` against `schema`: returns a normalized copy (caller frees)
   or NULL with the reason. `top` coerces/clamps a scalar like the SDK
   (`*coerced` set when the stored value must be corrected). */
yyjson_doc *schema_check(yyjson_val *val, yyjson_val *schema, int top,
                         int *coerced, char *err, size_t errcap);

/* ── records.c ──────────────────────────────────────────────────────── */
/* One stored key of the startup replay: validated and restored (not acted
   on). An invalid one is reported and removed. Returns 0, or -1. */
int  rec_put(const char *key, const char *raw, uint64_t rev);
/* A set request (json NULL: delete; merge: json is a merge patch of the
   current value; create: refused when the key holds a value): validated,
   applied and written, a new revision every time. With check it is only
   validated: *rev stays 0. Returns NULL with the value
   as applied (*out, malloc'd JSON) and its revision, or the refusal's code
   (public/codes.js: invalid, read-only, exists) with the message. */
const char *rec_set(const char *key, const char *json, int merge, int create, int check,
                    char **out, uint64_t *rev, char *err, size_t errcap);
/* Apply an own write (a command's parameter write) locally, then put it. */
int  rec_write(const char *key, const char *json, char *err, size_t errcap);
uint64_t rec_remove(const char *key);   /* the removal's revision, 0 when absent */
/* A valid value from what holds the key (holds.c): applied now, and written if `put`. `moving`: a step of a fade, which waits for
   no compile. Returns 0, or -1 with the reason. */
int  rec_hold(const char *key, const char *json, int moving, int put, char *err, size_t errcap);
/* Many programmer values in one step, { "<fixture>/<sub>/<channelType>": 0..1,
   or null to release }: all of them or none. Returns NULL with how many
   (*count), or the refusal's code with the message. */
const char *rec_program(yyjson_val *values, int *count, char *err, size_t errcap);
void rec_program_clear(void);           /* release every programmer value */
/* Order of the startup replay: dependencies first. */
int  rec_rank(const char *key);
/* Per-frame outputs: cuelist live records whose fade ended, the timecode
   live record, the status record. */
void rec_frame(void);
void rec_on_current(void *opaque, dmx_id_t cuelist, float cue);
void rec_on_compiled(void *opaque, int fresh);
/* A cuelist's cue ids in order (returns the count; out has room for CAP_CUES_PER_CL). */
int  rec_cue_ids(dmx_id_t cl, float *out);
float rec_current(dmx_id_t cl);
void rec_publish_live(dmx_id_t cl, int force);

/* ── holds.c ────────────────────────────────────────────────────────── */
void holds_restore(void);               /* once the show is read (held/dmx/... in the cache), before the playbacks */
/* A sample of playback/<ext>/<name>[/level] (json NULL: deleted), and all that the storage holds (main.c stored_plays). */
void holds_playback(const char *key, const char *json, uint64_t rev);
void holds_playbacks(const char *list, size_t len, int only, int64_t at);
void holds_source(const char *key, const char *json, uint64_t rev);  /* a sample of a key that source_follow follows */
void holds_sourced(const char *key);                                 /* source_ask is done */
void holds_frame(void);                 /* before the engine's frame: what is held moves on */
void holds_hand(const char *key);       /* the key was changed, but not by what holds it */
const char *holds_set(const char *key, const char *json, int merge, int check, char **out, uint64_t *rev, char *err, size_t errcap);
/* Follow any key of the show (main.c): its samples go to holds_source, and so does what is stored of it after source_ask, which
   returns 1 when holds_sourced is to come. */
int  source_follow(const char *key, z_owned_subscriber_t *sub);
int  source_ask(const char *key);

/* ── commands.c ─────────────────────────────────────────────────────── */
/* One query: `params` is its selector parameters (a set request's delete, expect). */
void cmd_handle(const char *key, const char *params, const char *payload, size_t len, z_owned_query_t *q);
/* When a request runs: 0 now, 1 at *at_ms (a command or a set with startAt=<hub ms> in its parameters, docs/
   MESH.md "Rule 1"), -1 refused (answered here: a bad startAt, or one more than 60 s ahead). */
int  cmd_when(const char *key, const char *params, z_owned_query_t *q, double *at_ms);
int  host_endpoints(char *buf, size_t cap); /* the served keys as a JSON array (main.c) */

/* ── the process ────────────────────────────────────────────────────── */
/* Compose a key in the session namespace ("<ns>/<key>", or key when there is none). zenoh-pico has no namespace
   setting, so this client applies it to every key it sends, and strips it from what arrives. */
void ns_key(char *out, size_t cap, const char *key);
const char *local_key(const char *key);
/* A liveliness token at `key`, which may be withdrawn at any time (main.c known_key). 0, or -1. */
int declare_token(z_owned_liveliness_token_t *token, const char *key);

typedef struct {
    z_owned_session_t session;
    char  ns[64];              /* STUDIO_NAMESPACE ("" when none) */
    char  ext_dir[1024];       /* the extension folder (its manifest.json), "" when no agent started it */
    char  version[32];
    char  svc_id[40];          /* the session's Zenoh id: the service token svc/dmx/<id> */
    tree_ctx_t *tree;
    double tick_hz;
    int    compile_ms;
    int    artnet_on, sacn_on;
    int    ready;              /* the startup replay is done */
    volatile int stop;
} host_t;
extern host_t H;

/* yyjson helpers */
double jnum(yyjson_val *o, const char *k, double def);
long long jint(yyjson_val *o, const char *k, long long def);
int    jbool(yyjson_val *o, const char *k, int def);
const char *jstr(yyjson_val *o, const char *k, const char *def);
/* Parse a key segment as a positive integer id (0 = invalid). */
dmx_id_t seg_id(const char *s, size_t n);

#define LOG(...) do { fprintf(stderr, "[dmx-host] " __VA_ARGS__); fputc('\n', stderr); } while (0)

#endif /* DMX_HOST_H */

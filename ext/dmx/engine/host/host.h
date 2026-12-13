/* host.h — dmx-host: the studio backend of the DMX extension.
 *
 * One process, one zenoh-pico client session to the hub's router. Zenoh
 * callbacks (queries, the shutdown key) only enqueue events; the main thread
 * owns the show and does everything else in order: set requests (validate,
 * apply, write, reply), commands and queries, the engine tick and the
 * Art-Net/sACN output. Every dmx/ key is written by this process alone
 * (docs/MESH.md "Rule 1"): the stored keys are read once at startup, and
 * every other client changes one with a request on set/dmx/<key>.
 *
 *   main.c      env, session, declarations, the event queue, the loop, outputs
 *   kv.c        the KV cache, own writes (timestamped puts/deletes), the hub
 *               clock, events, requests
 *   schema.c    the manifest's property schemas: matching, validation
 *   records.c   KV keys ↔ tree paths: records, live keys, cascades, live/status outputs
 *   commands.c  set/dmx/<key>, dmx/@command/<id> and the dmx/@shows, dmx/@import
 *               queries; show files
 *   http.c      a tiny blocking HTTP/1.1 client for the hub's /files API
 */
#ifndef DMX_HOST_H
#define DMX_HOST_H

#include <pthread.h>
#include <stdint.h>
#include <stddef.h>
#include <zenoh-pico.h>

#include "tree_priv.h"
#include "deps/yyjson.h"

/* ── the KV cache: every dmx/ key this process knows ───────────────── */
typedef struct entry {
    char       *key;       /* KV key without the prefix ("dmx/fixture/5") */
    char       *raw;       /* the JSON as stored (show files save this)    */
    yyjson_doc *doc;       /* the validated, normalized value              */
    uint64_t    rev;       /* revision (NTP64) of the value                */
    int         output;    /* a read-only output this process writes       */
    struct entry *next;
} entry_t;

entry_t *kv_find(const char *key);
entry_t *kv_set(const char *key, const char *raw, yyjson_doc *doc, uint64_t rev); /* takes doc */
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
int      hub_token(char *out, size_t cap);
int      live_token(const char *key, char *out, size_t cap, int timeout_ms);
int64_t  mono_us(void);

/* ── schema.c ───────────────────────────────────────────────────────── */
typedef struct {
    yyjson_val *schema;        /* NULL: not a declared key */
    int         read_only;
    int         persist;       /* 0: "persist": false */
} prop_t;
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
   applied and written, a new revision every time. Returns NULL with the value
   as applied (*out, malloc'd JSON) and its revision, or the refusal's code
   (public/codes.js: invalid, read-only, exists) with the message. */
const char *rec_set(const char *key, const char *json, int merge, int create,
                    char **out, uint64_t *rev, char *err, size_t errcap);
/* Apply an own write (a command's parameter write) locally, then put it. */
int  rec_write(const char *key, const char *json, char *err, size_t errcap);
/* The same for a show load: a restore (a cue's `current` snaps, no fade). */
int  rec_import(const char *key, const char *json, char *err, size_t errcap);
uint64_t rec_remove(const char *key);   /* the removal's revision, 0 when absent */
/* Order of the startup replay / a show load: dependencies first. */
int  rec_rank(const char *key);
/* Reset the show to empty (cache and engine). */
void rec_reset(void);
/* Per-frame outputs: cuelist live records whose fade ended, the timecode
   live record, the status record. */
void rec_frame(void);
void rec_on_current(void *opaque, dmx_id_t cuelist, float cue);
void rec_on_compiled(void *opaque, int fresh);
/* A cuelist's cue ids in order (returns the count; out has room for CAP_CUES_PER_CL). */
int  rec_cue_ids(dmx_id_t cl, float *out);
float rec_current(dmx_id_t cl);
void rec_publish_live(dmx_id_t cl, int force);
/* Records for objects the GDTF import created (families, channel types,
   fixture types not known before) — written to KV as own writes. */
void rec_publish_object(const char *kind, dmx_id_t id);

/* ── commands.c ─────────────────────────────────────────────────────── */
/* One query: `params` is its selector parameters (a set request's delete, expect). */
void cmd_handle(const char *key, const char *params, const char *payload, size_t len, z_owned_query_t *q);
/* When a request runs: 0 now, 1 in *ahead_ms (a command with startAt=<hub ms> in its parameters, docs/
   extensions.md "Commands"), -1 refused (answered here: a bad startAt, or one more than 60 s ahead). */
int  cmd_when(const char *key, const char *params, z_owned_query_t *q, double *ahead_ms);
int  host_endpoints(char *buf, size_t cap); /* the served keys as a JSON array (main.c) */

/* ── files.c ────────────────────────────────────────────────────────── */
/* The show's files over the bus (`@files/<agent>`); paths are `<ns>/<path>`, such as dmx/shows/a.show.json. */
typedef struct {
    char     name[256];
    int64_t  size;
    double   mtime;            /* ms since the epoch, the newest copy's */
} files_entry_t;
/* The newest copy among the agents, NUL-terminated (caller frees); NULL with err. */
char *files_read(const char *path, size_t *len, char *err, size_t errcap);
/* The files of a folder across the agents, one entry per name (caller frees *out); 0 when there are none. */
int   files_list(const char *dir, files_entry_t **out);
/* Writes to this engine's agent (STUDIO_NAME), or to every agent without one. 0, or -1 with err. */
int   files_write(const char *path, const void *data, size_t len, char *err, size_t errcap);

/* ── the process ────────────────────────────────────────────────────── */
/* Compose a key in the session namespace ("<ns>/<key>", or key when there is none). zenoh-pico has no namespace
   setting, so this client applies it to every key it sends, and strips it from what arrives. */
void ns_key(char *out, size_t cap, const char *key);

typedef struct {
    z_owned_session_t session;
    char  ns[64];              /* STUDIO_NAMESPACE ("" when none) */
    char  ext_dir[1024];       /* the extension folder (manifest.json, demo.show.json) */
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

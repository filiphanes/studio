package hub

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
)

func TestPersisted(t *testing.T) {
	exts := map[string][]string{"media": {"media.*.live", "media.*.position"}}
	cases := []struct {
		key  string
		want bool
	}{
		{"layout.worship", true},
		{"config.lyrics", true},
		{"channel.media.main", true},
		{"timer.onair", true},
		{"keymap.lyrics.next", true},
		{"media.program.file", true},
		{"media.program.volume", true},
		{"media.program.live", false},
		{"media.program.live.nested", false},
		{"media.program.position", false},
		{"media.program.position.sub", false},
		{"media.program.live2", true},
		{"media.program", true},
		{"presence.worship.tab", false},
		{"unknown.key", false},
		{"media", false},
		{"", false},
	}
	for _, c := range cases {
		if got := persisted(c.key, exts); got != c.want {
			t.Errorf("persisted(%q) = %v, want %v", c.key, got, c.want)
		}
	}

	// An extension that registers no ephemeral patterns persists everything under its id prefix.
	if !persisted("lyrics.index", map[string][]string{"lyrics": {}}) {
		t.Error("extension with no ephemeral patterns should persist its keys")
	}
}

// covers is the allocation-free `matchSubject(p, key) || matchSubject(p+".>", key)` the watcher uses.
func TestCovers(t *testing.T) {
	cases := []struct {
		pattern, subject string
		want             bool
	}{
		{"a.b", "a.b", true},
		{"a.b", "a.b.c", true},
		{"a.b", "a.bc", false},
		{"a.b", "a", false},
		{"a.*", "a.b", true},
		{"a.*", "a.b.c", true},
		{"a.*", "a.bc", true},
		{"a.*", "a", false},
		{"*.b", "a.c", false},
		{"a.*.>", "a.b", false},
		{"a.*.>", "a.b.c.d", true},
		{"a.>", "a", false},
		{"a.>", "a.b", true},
		{"a.>", "ab.c", false},
		{">", "a", true},
		{">", "a.b.c", true},
		{">", "", true}, // matchSubject's ">" shortcut matches even an empty subject; keys are never empty
		{"media.status", "media.statuses", false},
		{"media.status", "media.status.screens", true},
		{"a.>.b", "a.c", true}, // a non-trailing ">" still matches anything below it, as matchSubject does
	}
	for _, c := range cases {
		got := covers(c.pattern, c.subject)
		// The pre-optimization definition, for reference.
		want := matchSubject(c.pattern, c.subject) || matchSubject(c.pattern+".>", c.subject)
		if got != want || got != c.want {
			t.Errorf("covers(%q, %q) = %v, want %v (reference %v)", c.pattern, c.subject, got, c.want, want)
		}
	}
}

// startTestKV runs a throwaway embedded NATS server and returns the hub's KV handle. Tests never touch the
// hub's own nats/ folder or ports: the server binds random ports inside a temporary store.
func startTestKV(t *testing.T) (*KV, *nats.Conn) {
	t.Helper()
	log := &Logger{out: io.Discard, err: io.Discard}
	cfg := &Config{NatsHost: "127.0.0.1", NatsPort: -1, NatsWSPort: -1, NatsDir: t.TempDir()}
	ns, err := startNATS(cfg, log)
	if err != nil {
		t.Fatalf("start NATS: %v", err)
	}
	nc, err := inProcess(ns, "test")
	if err != nil {
		ns.Shutdown()
		ns.WaitForShutdown()
		t.Fatalf("connect: %v", err)
	}
	t.Cleanup(func() {
		nc.Close()
		ns.Shutdown()
		ns.WaitForShutdown()
	})
	kv, err := openKV(nc, "test")
	if err != nil {
		t.Fatalf("open KV: %v", err)
	}
	return kv, nc
}

// At boot every known extension's saved keys are restored before the persistence watcher follows the bucket: a
// disabled extension's state is in KV too, and the watcher's first pass (the current bucket) matches p.stored, so
// it arms no save. Both extensions are UI-only, so apply never launches a backend.
func TestRestoreAtBootBeforeWatch(t *testing.T) {
	kv, nc := startTestKV(t)
	log := &Logger{out: io.Discard, err: io.Discard}
	file := filepath.Join(t.TempDir(), "state.json")
	state := `{"kv":{
		"alpha.song":"Amazing Grace",
		"alpha.main.value":{"n":1},
		"beta.main.value":{"n":2},
		"config.ext.beta":{"enabled":false}
	}}`
	if err := os.WriteFile(file, []byte(state), 0o644); err != nil {
		t.Fatal(err)
	}

	p := newPersist(file, time.Hour, kv, log)
	p.Load() // reads the file, caches every key, puts the core prefixes (config.ext.beta) into KV

	m := newManager(&Config{}, kv, nc, p, log)
	m.exts["alpha"] = &extension{id: "alpha", manifest: manifest{}, status: "stopped"}
	m.exts["beta"] = &extension{id: "beta", manifest: manifest{}, status: "stopped"}
	m.apply(m.exts["alpha"], false) // enabled by default
	m.apply(m.exts["beta"], false)  // config.ext.beta disables it

	for key, want := range map[string]string{
		"alpha.song":       `"Amazing Grace"`,
		"alpha.main.value": `{"n":1}`,
		"beta.main.value":  `{"n":2}`,
	} {
		if got, ok := kv.Get(key); !ok || string(got) != want {
			t.Errorf("KV %s = %q (exists %v), want %q", key, got, ok, want)
		}
	}

	// WatchAll's first pass: every key currently in the bucket, as Start's watcher delivers it.
	for _, key := range kv.Keys(">") {
		value, ok := kv.Get(key)
		if !ok {
			t.Fatalf("key %q disappeared while reading it", key)
		}
		p.watchUpdate(key, value, false)
	}

	p.mu.Lock()
	timer, stored := p.timer, len(p.stored)
	p.mu.Unlock()
	if timer != nil {
		t.Error("restoring saved keys armed a save for an unchanged state file")
	}
	if stored != 4 {
		t.Errorf("stored has %d entries, want 4 (alpha 2 + beta 1 + config.ext.beta)", stored)
	}
}

// The watcher reuses its message buffers, so p.stored holds its own copy, and a redelivery of equal bytes is not
// a change (it must not arm a save).
func TestWatchUpdateCopiesValue(t *testing.T) {
	p := &Persist{stored: map[string]json.RawMessage{}, exts: map[string][]string{"media": nil}, every: time.Hour,
		log: &Logger{out: io.Discard, err: io.Discard}}
	defer func() {
		p.mu.Lock()
		if p.timer != nil {
			p.timer.Stop()
		}
		p.mu.Unlock()
	}()
	value := json.RawMessage(`{"n":1}`)
	p.watchUpdate("media.main.file", value, false)
	value[5] = '9'
	if got := string(p.stored["media.main.file"]); got != `{"n":1}` {
		t.Errorf("stored = %s, want the value as delivered", got)
	}
	p.mu.Lock()
	p.timer.Stop()
	p.timer = nil
	p.mu.Unlock()
	p.watchUpdate("media.main.file", json.RawMessage(`{"n":1}`), false)
	p.mu.Lock()
	timer := p.timer
	p.mu.Unlock()
	if timer != nil {
		t.Error("an unchanged redelivery armed a save")
	}
}

// The early rejection is what keeps a show's write rate off the state file: an ephemeral key, a foreign key
// and a deletion of an unknown key touch nothing, arm no save, and never look at the value (so a non-JSON
// value there would not matter — it is only converted when it is actually kept).
func TestWatchUpdateIgnoresUnpersisted(t *testing.T) {
	p := &Persist{stored: map[string]json.RawMessage{}, exts: map[string][]string{"media": {"media.*.live"}},
		every: time.Hour, log: &Logger{out: io.Discard, err: io.Discard}}
	defer func() {
		p.mu.Lock()
		if p.timer != nil {
			p.timer.Stop()
		}
		p.mu.Unlock()
	}()
	for _, c := range []struct {
		key   string
		value []byte
	}{
		{"media.main.live", []byte(`not json at all`)},
		{"media.main.live.title", []byte(`{"at":1}`)},
		{"presence.worship.tab1", []byte(`"alice"`)},
		{"unknown.key", []byte(`{}`)},
	} {
		p.watchUpdate(c.key, c.value, false)
	}
	p.watchUpdate("media.ghost.value", nil, true) // deleting a key the file never held
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.stored) != 0 || p.timer != nil {
		t.Errorf("unpersisted deliveries stored %d keys, timer %v", len(p.stored), p.timer != nil)
	}
}

// The watcher keeps raw bytes (no JSON work on a delivery); Save encodes them: a non-JSON value written straight
// into the bucket by a foreign client becomes a JSON string, so state.json always parses, and a JSON value is
// stored as JSON.
func TestWatchUpdateValueEncoding(t *testing.T) {
	file := filepath.Join(t.TempDir(), "state.json")
	p := &Persist{file: file, stored: map[string]json.RawMessage{}, exts: map[string][]string{"lyrics": {}},
		every: time.Hour, log: &Logger{out: io.Discard, err: io.Discard}}
	p.watchUpdate("lyrics.song", []byte(`Amazing Grace`), false) // plain text, as `nats kv put` would write
	p.watchUpdate("lyrics.index", []byte(` 3 `), false)          // already JSON
	if got := string(p.stored["lyrics.song"]); got != `Amazing Grace` {
		t.Errorf("watcher stored %q, want the raw bytes", got)
	}
	p.Save()
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var state struct {
		KV map[string]json.RawMessage `json:"kv"`
	}
	if err := json.Unmarshal(raw, &state); err != nil {
		t.Fatalf("state.json is not valid JSON: %v\n%s", err, raw)
	}
	if got := string(state.KV["lyrics.song"]); got != `"Amazing Grace"` {
		t.Errorf("plain-text value saved as %s", got)
	}
	if got := string(state.KV["lyrics.index"]); got != `3` {
		t.Errorf("JSON value saved as %q, want 3", got)
	}
}

// Save stops the pending timer and writes every stored key, so a save scheduled by a write never follows a
// manual or shutdown save.
func TestSaveWritesStored(t *testing.T) {
	file := filepath.Join(t.TempDir(), "state.json")
	p := &Persist{file: file, stored: map[string]json.RawMessage{
		"layout.worship": json.RawMessage(`{"id":"worship"}`),
		"lyrics.song":    json.RawMessage(`"Amazing Grace"`),
	}, exts: map[string][]string{}, log: &Logger{out: io.Discard, err: io.Discard}}
	p.timer = time.AfterFunc(time.Hour, p.Save)
	p.Save()
	p.mu.Lock()
	timer := p.timer
	p.mu.Unlock()
	if timer != nil {
		t.Error("Save did not clear the pending timer")
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var state struct {
		KV map[string]json.RawMessage `json:"kv"`
	}
	if err := json.Unmarshal(raw, &state); err != nil {
		t.Fatalf("state.json is not valid JSON: %v", err)
	}
	if len(state.KV) != 2 || string(state.KV["lyrics.song"]) != `"Amazing Grace"` {
		t.Errorf("state.json = %s", raw)
	}
}

// The watcher's per-delivery cost for the writes a live show produces in bulk: none of these may allocate.
func BenchmarkWatchUpdateForeign(b *testing.B) {
	p := &Persist{stored: map[string]json.RawMessage{}, exts: map[string][]string{"media": {"media.*.live"}},
		every: time.Hour, log: &Logger{out: io.Discard, err: io.Discard}}
	value := []byte(`"alice"`)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		p.watchUpdate("presence.worship.tab1", value, false)
	}
}

// A persisted delivery that changes nothing: the most a saved key can cost the watcher (copy + compare).
func BenchmarkWatchUpdatePersistedNoop(b *testing.B) {
	p := &Persist{stored: map[string]json.RawMessage{
		"lyrics.index": json.RawMessage(`{"src":"fader","v":128}`),
	}, exts: map[string][]string{"lyrics": {"lyrics.live"}}, every: time.Hour,
		log: &Logger{out: io.Discard, err: io.Discard}}
	value := []byte(`{"src":"fader","v":128}`)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		p.watchUpdate("lyrics.index", value, false)
	}
}

func BenchmarkWatchUpdateEphemeral(b *testing.B) {
	p := &Persist{stored: map[string]json.RawMessage{}, exts: map[string][]string{
		"dmx": {"dmx.*.meter", "dmx.*.status", "dmx.*.ch.*.live"},
	}, every: time.Hour, log: &Logger{out: io.Discard, err: io.Discard}}
	value := []byte(`{"v":128}`)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		p.watchUpdate("dmx.stage.ch.12.live", value, false)
	}
}

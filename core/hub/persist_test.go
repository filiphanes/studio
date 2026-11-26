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
		{"unknown.key", false},
		{"media", false},
		{"", false},
	}
	for _, c := range cases {
		if got := persisted(c.key, exts); got != c.want {
			t.Errorf("persisted(%q) = %v, want %v", c.key, got, c.want)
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

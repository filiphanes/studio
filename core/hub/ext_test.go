package hub

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// newTestManager builds a manager over extensions read from real folders (so manifests carry their precomputed
// prefix list), each in the given status. No KV, no bus: only the in-memory parts under test.
func newTestManager(t *testing.T, specs []struct{ id, manifest, status string }) *Manager {
	t.Helper()
	dir := t.TempDir()
	m := &Manager{exts: map[string]*extension{}}
	for _, s := range specs {
		d := filepath.Join(dir, s.id)
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "manifest.json"), []byte(s.manifest), 0o644); err != nil {
			t.Fatal(err)
		}
		rec, err := readManifest(d, s.id)
		if err != nil {
			t.Fatalf("%s: %v", s.id, err)
		}
		rec.status = s.status
		m.exts[rec.id] = rec
	}
	m.mu.Lock()
	m.rebuildRoutesLocked()
	m.mu.Unlock()
	return m
}

// The route table answers every request without the manager lock, picks the longest declared prefix and applies
// the same filters as before: an extension with a backend that is not disabled is routable, and its status travels
// with the route so the mount can answer 503 for a stopped backend.
func TestHTTPRouteTable(t *testing.T) {
	m := newTestManager(t, []struct{ id, manifest, status string }{
		{"ograf", `{"backend":"backend.js","http":["/ograf/v1","/ografiext"]}`, "running"},
		{"media", `{"backend":"backend.js","http":["/ograf/v1/media","/api/x","/ext/y","/files/z","nope"]}`, "running"},
		{"stopped", `{"backend":"backend.js","http":["/st"]}`, "stopped"},
		{"off", `{"backend":"backend.js","http":["/off"]}`, "disabled"},
		{"painel", `{"http":["/uionly"]}`, "ui-only"},
	})
	cases := []struct {
		path        string
		id, prefix  string
		status      string
		ok          bool
		description string
	}{
		{"/ograf/v1", "ograf", "/ograf/v1", "running", true, "the prefix itself"},
		{"/ograf/v1/step", "ograf", "/ograf/v1", "running", true, "a path under it"},
		{"/ograf/v1x", "", "", "", false, "a prefix must end at a path segment"},
		{"/ografiext/layers", "ograf", "/ografiext", "running", true, "a second declared prefix"},
		{"/ograf/v1/media/x", "media", "/ograf/v1/media", "running", true, "the longest prefix wins"},
		{"/st/x", "stopped", "/st", "stopped", true, "a stopped backend is still routed (503)"},
		{"/off/x", "", "", "", false, "a disabled extension is not routed"},
		{"/uionly/x", "", "", "", false, "an extension without a backend is not routed"},
		{"/api/x", "", "", "", false, "core paths cannot be mounted"},
		{"/ext/y", "", "", "", false, "core paths cannot be mounted"},
		{"/files/z", "", "", "", false, "core paths cannot be mounted"},
		{"/nope", "", "", "", false, "an invalid prefix is dropped"},
	}
	for _, c := range cases {
		id, prefix, status, ok := m.HTTPRoute(c.path)
		if ok != c.ok || (ok && (id != c.id || prefix != c.prefix || status != c.status)) {
			t.Errorf("HTTPRoute(%q) = %q %q %q %v, want %q %q %q %v (%s)", c.path, id, prefix, status, ok, c.id, c.prefix, c.status, c.ok, c.description)
		}
	}
	if _, _, _, ok := (&Manager{}).HTTPRoute("/ograf/v1"); ok {
		t.Error("a manager that never built its table must not route")
	}
}

// A status transition refreshes the table: disabling an extension takes its mount away at once, without any I/O
// under the lock.
func TestHTTPRouteFollowsStatus(t *testing.T) {
	m := newTestManager(t, []struct{ id, manifest, status string }{
		{"ograf", `{"backend":"backend.js","http":["/ograf/v1"]}`, "running"},
	})
	ext := m.exts["ograf"]
	m.mu.Lock()
	ext.status = "disabled"
	_ = m.statusUpdateLocked(ext) // what every transition does before writing ext.<id>
	m.mu.Unlock()
	if _, _, _, ok := m.HTTPRoute("/ograf/v1"); ok {
		t.Error("a disabled extension is still routed")
	}
	m.mu.Lock()
	ext.status = "running"
	_ = m.statusUpdateLocked(ext)
	m.mu.Unlock()
	if id, _, _, ok := m.HTTPRoute("/ograf/v1/step"); !ok || id != "ograf" {
		t.Error("a re-enabled extension is not routed again")
	}
}

// The enabled cache is what keeps a status update from reading config.ext.<id>: an extension starts enabled,
// follows the KV value (including its removal), and the shell is always enabled.
func TestEnabledCache(t *testing.T) {
	media := &extension{id: "media"}
	shell := &extension{id: shellExtension}
	m := &Manager{exts: map[string]*extension{"media": media, "shell": shell}}

	if !enabledValue(media, nil) {
		t.Error("an extension without a config starts enabled")
	}
	m.onConfigChange("config.ext.media", json.RawMessage(`{"enabled":true}`), false)
	if !media.enabled {
		t.Error("config.ext.media enabled:true did not reach the cache")
	}
	m.onConfigChange("config.ext.media", json.RawMessage(`{"enabled":false}`), false)
	if media.enabled {
		t.Error("config.ext.media enabled:false did not reach the cache")
	}
	m.onConfigChange("config.ext.media", json.RawMessage(`{}`), false)
	if !media.enabled {
		t.Error("a config without enabled means enabled")
	}
	m.onConfigChange("config.ext.media", nil, true) // the key was deleted
	if !media.enabled {
		t.Error("a deleted config means enabled")
	}

	// A value that is not the { enabled } record (a bare boolean, or not JSON at all) means "unset" — the same
	// result as reading it through asJSON + Unmarshal before, and only `enabled` is ever decoded.
	m.onConfigChange("config.ext.media", []byte(`{"enabled":false}`), false)
	m.onConfigChange("config.ext.media", []byte(`true`), false)
	if !media.enabled {
		t.Error("a bare true is not the { enabled } record: it means unset")
	}
	m.onConfigChange("config.ext.media", []byte(`{"enabled":false}`), false)
	m.onConfigChange("config.ext.media", []byte("not json"), false)
	if !media.enabled {
		t.Error("a non-JSON value is not the { enabled } record: it means unset")
	}

	// Anything that is not exactly config.ext.<id> is not the manager's business.
	m.onConfigChange("config.ext.media", json.RawMessage(`{"enabled":false}`), false)
	m.onConfigChange("config.ext.media.file", json.RawMessage(`{"enabled":true}`), false)
	m.onConfigChange("config.ext.unknown", json.RawMessage(`{"enabled":true}`), false)
	m.onConfigChange("media.index", json.RawMessage(`{"enabled":true}`), false)
	if media.enabled {
		t.Error("an unrelated key changed the enabled cache")
	}

	m.onConfigChange("config.ext.shell", json.RawMessage(`{"enabled":false}`), false)
	if !shell.enabled {
		t.Error("the shell can never be disabled")
	}

	if !enabledValue(&extension{id: "default"}, nil) {
		t.Error("an unset config enables an extension")
	}
	no := false
	if enabledValue(&extension{id: "x"}, &no) {
		t.Error("enabled:false disables an extension")
	}

	// The manifest's "enabled" default is the fallback when no config key exists (gst and playout ship disabled).
	off := &extension{id: "off", manifest: manifest{Enabled: json.RawMessage(`false`)}}
	if enabledValue(off, nil) {
		t.Error("a manifest with enabled:false must disable an extension without a config key")
	}
	yes := true
	if !enabledValue(off, &yes) {
		t.Error("config.ext.<id> enabled:true must win over the manifest default")
	}
	if !enabledValue(&extension{id: shellExtension, manifest: manifest{Enabled: json.RawMessage(`false`)}}, nil) {
		t.Error("the shell can never be disabled, not even by its manifest")
	}
}

// A manifest's "enabled" default is the whole state when no config.ext.<id> key exists: an extension shipped
// disabled (gst, playout on machines without GStreamer) stays off until an operator enables it, and deleting the
// key falls back to the manifest default again.
func TestManifestEnabledDefault(t *testing.T) {
	kv, nc := startTestKV(t)
	log := &Logger{out: io.Discard, err: io.Discard}
	p := newPersist(filepath.Join(t.TempDir(), "state.json"), time.Hour, kv, log)
	m := newManager(&Config{}, kv, nc, p, log)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{"id":"gst","enabled":false}`), 0o644); err != nil {
		t.Fatal(err)
	}
	ext, err := readManifest(dir, "gst")
	if err != nil {
		t.Fatal(err)
	}
	m.exts["gst"] = ext

	status := func() (enabled bool, status string) {
		var rec struct {
			Enabled bool   `json:"enabled"`
			Status  string `json:"status"`
		}
		if !kv.GetInto("ext.gst", &rec) {
			t.Fatal("ext.gst was not published")
		}
		return rec.Enabled, rec.Status
	}

	m.apply(ext, false) // no config.ext.gst: the manifest default decides
	if ext.status != "disabled" {
		t.Errorf("status = %q, want disabled (the manifest's enabled:false default)", ext.status)
	}
	if enabled, got := status(); enabled || got != "disabled" {
		t.Errorf("ext.gst = {enabled: %v, status: %q}, want {false, disabled}", enabled, got)
	}

	// The watch is the one Init starts, after the first scan: a write takes effect at once, with no toggle, reload or
	// restart.
	m.watchConfig()
	t.Cleanup(m.Shutdown)
	if _, err := kv.PutValue("config.ext.gst", map[string]any{"enabled": true}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "config.ext.gst enabled:true starts the extension", func() bool {
		enabled, got := status()
		return enabled && got != "disabled"
	})

	if err := kv.Delete("config.ext.gst"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "deleting config.ext.gst returns the manifest default", func() bool {
		enabled, got := status()
		return !enabled && got == "disabled"
	})
}

// A config write reports whether the effective enable state changed, and that is what asks for an apply: a repeat of
// the same state, a deleted key whose default is already in force, or a key for an extension that is not discovered
// yet asks for nothing.
func TestConfigChangeReportsTheEffectiveState(t *testing.T) {
	media := &extension{id: "media", enabled: true}
	shell := &extension{id: shellExtension, enabled: true}
	m := &Manager{exts: map[string]*extension{"media": media, "shell": shell}}

	check := func(key, value string, deleted bool, wantID string, wantChanged bool) {
		t.Helper()
		id, changed := m.onConfigChange(key, []byte(value), deleted)
		if id != wantID || changed != wantChanged {
			t.Errorf("%s %s: got (%q, %v), want (%q, %v)", key, value, id, changed, wantID, wantChanged)
		}
	}
	check("config.ext.media", `{"enabled":true}`, false, "media", false)
	check("config.ext.media", `{"enabled":false}`, false, "media", true)
	check("config.ext.media", `{"enabled":false}`, false, "media", false)
	check("config.ext.media", "", true, "media", true) // deleted: the manifest default (enabled) is in force again
	check("config.ext.media", "", true, "media", false)
	check("config.ext.shell", `{"enabled":false}`, false, "shell", false) // the shell is always enabled
	check("config.ext.lyrics", `{"enabled":false}`, false, "", false)     // not discovered yet
	check("config.ext.media.x", `{"enabled":false}`, false, "", false)    // not an extension's own key
}

// Shutdown ends the lifecycle: an apply that comes later (a config write still in flight, a reload) starts nothing
// and writes no status, so no backend is left running behind a stopped hub.
func TestShutdownStopsApplies(t *testing.T) {
	kv, nc := startTestKV(t)
	log := &Logger{out: io.Discard, err: io.Discard}
	p := newPersist(filepath.Join(t.TempDir(), "state.json"), time.Hour, kv, log)
	m := newManager(&Config{}, kv, nc, p, log)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{"id":"ui","enabled":false}`), 0o644); err != nil {
		t.Fatal(err)
	}
	ext, err := readManifest(dir, "ui")
	if err != nil {
		t.Fatal(err)
	}
	m.exts["ui"] = ext
	m.apply(ext, false)
	m.Shutdown()

	if _, err := kv.PutValue("config.ext.ui", map[string]any{"enabled": true}); err != nil {
		t.Fatal(err)
	}
	m.apply(ext, false)
	var rec struct {
		Status string `json:"status"`
	}
	if !kv.GetInto("ext.ui", &rec) || rec.Status != "disabled" {
		t.Errorf("ext.ui status = %q after Shutdown, want it left disabled", rec.Status)
	}
}

// waitFor polls until cond holds and fails the test after a few seconds.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out: %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// /ext/<id>/<file> must never serve the backend's source: the deny path is resolved once with the manifest.
func TestStaticDirDeniesBackend(t *testing.T) {
	dir := t.TempDir()
	write := func(body string) *extension {
		if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
		rec, err := readManifest(dir, "demo")
		if err != nil {
			t.Fatal(err)
		}
		return rec
	}
	m := &Manager{exts: map[string]*extension{}}
	m.exts["demo"] = write(`{"backend":"./driver.js"}`)
	if got, deny, ok := m.StaticDir("demo"); !ok || got != dir || deny != "driver.js" {
		t.Errorf("StaticDir = %q %q %v, want %q %q true", got, deny, ok, dir, "driver.js")
	}
	m.exts["demo"] = write(`{"backend":{"command":"bin/driver"}}`)
	if _, deny, _ := m.StaticDir("demo"); deny != "" {
		t.Errorf("an object backend denies %q, want nothing", deny)
	}
	if _, _, ok := m.StaticDir("missing"); ok {
		t.Error("an unknown extension has no folder")
	}
}

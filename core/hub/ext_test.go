package hub

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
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

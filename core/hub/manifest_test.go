package hub

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// A bad declaration is a warning, never a load failure. These cases pin what is accepted.
func TestDeclarationIssues(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want int
	}{
		{"own exact key", `{"properties": {"config.media.channels": {"type": "array"}}}`, 0},
		{"own prefix", `{"properties": {"media.>": {"type": "object"}}}`, 0},
		{"own channels", `{"properties": {"channel.media.*": {"type": "object"}}}`, 0},
		{"foreign channels", `{"properties": {"channel.ograf.*": {"type": "object"}}}`, 1},
		{"foreign kv key", `{"properties": {"config.ograf.renderers": {"type": "object"}}}`, 1},
		{"schema is not an object", `{"properties": {"config.media.x": "nope"}}`, 1},
		{"null schema", `{"properties": {"config.media.x": null}}`, 1},
		{"malformed subject", `{"properties": {"config.media..x": {"type": "object"}}}`, 1},
		{"external ref", `{"properties": {"config.media.x": {"$ref": "https://example.test/s.json"}}}`, 1},
		{"local ref", `{"properties": {"config.media.x": {"items": {"$ref": "#/$defs/a"}, "$defs": {"a": {"type": "string"}}}}}`, 0},
		{"command", `{"commands": {"stop": {"keys": ["k"], "input": {"type": "object"}, "idempotent": true}}}`, 0},
		{"command with a bad scope and input", `{"commands": {"stop": {"scope": "everywhere", "input": "x"}}}`, 2},
		{"command with an unknown member", `{"commands": {"stop": {"run": "x"}}}`, 1},
		{"bad command id", `{"commands": {"a.b": {}}}`, 1},
		{"event", `{"events": {"error": {"data": {"type": "object"}}}}`, 0},
		{"own stream", `{"events": {"output": {"subject": "media.*.output"}}}`, 0},
		{"foreign stream", `{"events": {"output": {"subject": "playout.*.output"}}}`, 1},
		{"own key not persisted", `{"properties": {"media.*.meter": {"type": "number", "persist": false}}}`, 0},
		{"core key cannot opt out", `{"properties": {"channel.media.*": {"type": "object", "persist": false}}}`, 1},
		{"persist is not a boolean", `{"properties": {"media.x": {"persist": "no"}}}`, 1},
		{"contribution", `{"contributes": {"rundown.cue": {"media": {"address": "media.{channel}.file"}}}}`, 0},
		{"contribution point without an owner", `{"contributes": {"cue": {"media": {}}}}`, 1},
		{"contribution entry is not an object", `{"contributes": {"rundown.cue": {"media": "x", "a.b": {}}}}`, 2},
		{"enabled on", `{"enabled": true}`, 0},
		{"enabled off", `{"enabled": false}`, 0},
		{"enabled is not a boolean", `{"enabled": "yes"}`, 1},
		{"enabled is null", `{"enabled": null}`, 1},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var m manifest
			if err := json.Unmarshal([]byte(c.raw), &m); err != nil {
				t.Fatal(err)
			}
			if got := m.declarationIssues("media"); len(got) != c.want {
				t.Errorf("declarationIssues() = %d issues, want %d: %v", len(got), c.want, got)
			}
		})
	}
}

func TestLocalRefs(t *testing.T) {
	if !localRefs(map[string]any{"items": map[string]any{"$ref": "#/$defs/a"}}) {
		t.Error("a local ref should pass")
	}
	if localRefs(map[string]any{"items": []any{map[string]any{"$ref": "a.json"}}}) {
		t.Error("a relative external ref should fail")
	}
}

// Catalogs are discovered, not declared: the language is a locales/*.json file name.
func TestLocaleLangs(t *testing.T) {
	dir := t.TempDir()
	if got := localeLangs(dir); len(got) != 0 {
		t.Errorf("no locales folder: got %v, want none", got)
	}
	if err := os.MkdirAll(filepath.Join(dir, "locales", "de.json"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"sk.json", "en.json", "pt-BR.json", "notes.txt", "_draft.json"} {
		if err := os.WriteFile(filepath.Join(dir, "locales", name), []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want := []string{"en", "pt-BR", "sk"}
	got := localeLangs(dir)
	if !slices.Equal(got, want) {
		t.Errorf("localeLangs() = %v, want %v", got, want)
	}
}

// A folder name comes from disk and becomes a KV key token (ext.<id>, config.ext.<id>, "<id>.…"): a name that
// cannot be one token is skipped at the boundary, before any key is built from it.
func TestFolderNameIsOneKeyToken(t *testing.T) {
	for _, name := range []string{"a b", "a.b", "a>b", "", "../x", "a\tb"} {
		dir := t.TempDir()
		os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{"name":"x"}`), 0o644)
		if _, err := readManifest(dir, name); err == nil {
			t.Errorf("folder name %q was accepted", name)
		}
	}
	for _, name := range []string{"demo", "media-v2", "a_b", "Disk_1"} {
		dir := t.TempDir()
		os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{"name":"x"}`), 0o644)
		if _, err := readManifest(dir, name); err != nil {
			t.Errorf("folder name %q: %v", name, err)
		}
	}
	// The id a manifest declares is still checked, and is a strict subset of a key token.
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{"id":"a.b"}`), 0o644)
	if _, err := readManifest(dir, "demo"); err == nil {
		t.Error("a dotted manifest id was accepted")
	}
}

// An extension id is a top-level namespace, so the core's own namespaces cannot be extension ids.
func TestReservedIDs(t *testing.T) {
	for _, id := range []string{"config", "layout", "event", "channel", "Command", "hub", "shared"} {
		dir := t.TempDir()
		os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{"id":"`+id+`"}`), 0o644)
		if _, err := readManifest(dir, "x"); err == nil {
			t.Errorf("id %q accepted", id)
		}
	}
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{"id":"lighting"}`), 0o644)
	if _, err := readManifest(dir, "x"); err != nil {
		t.Errorf("lighting: %v", err)
	}
}

func TestDiscoverPanels(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "panels"), 0o755)
	os.WriteFile(filepath.Join(dir, "panels", "operator.js"), []byte("/** doc */\nexport const icon = 'lyrics';\nexport const role = 'operate';\nexport function mount() {}\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "panels", "plain.js"), []byte("export const role = 'juggle';\nexport function mount() {}\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "panels", "notes.txt"), []byte("x"), 0o644)
	man := manifest{
		Panels:      json.RawMessage(`[{"id":"plain","icon":"grid"},{"id":"extra","module":"./extra.js"}]`),
		Contributes: json.RawMessage(`{"shell.inspector":{"cue":{"kinds":["x.cue"],"module":"inspect/cue.js"}},"rundown.cue":{"song":{"address":"x.song"}}}`),
	}
	got := map[string]map[string]any{}
	for _, p := range man.panels(dir) {
		got[str(p, "id")] = p
	}
	if len(got) != 3 {
		t.Fatalf("panels = %v", got)
	}
	if str(got["operator"], "module") != "panels/operator.js" || str(got["operator"], "icon") != "lyrics" || str(got["operator"], "role") != "operate" {
		t.Errorf("operator = %v", got["operator"])
	}
	if _, ok := got["plain"]["role"]; ok {
		t.Errorf("an unknown role is ignored: %v", got["plain"])
	}
	if str(got["plain"], "module") != "panels/plain.js" || str(got["plain"], "icon") != "grid" {
		t.Errorf("a manifest entry overrides the discovered icon: %v", got["plain"])
	}
	if str(got["extra"], "module") != "./extra.js" {
		t.Errorf("extra = %v", got["extra"])
	}
	if ui := man.uiFiles(dir); !ui["panels/operator.js"] || !ui["extra.js"] || !ui["inspect/cue.js"] {
		t.Errorf("uiFiles = %v", ui)
	}
}

// The resolved manifest is immutable for one rev: the cache avoids re-reading the file and every panel module,
// and a rev bump (a UI-file save or a reload) is what invalidates it.
func TestManifestJSONCache(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{"id":"demo","name":"Demo"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(filepath.Join(dir, "panels"), 0o755)
	os.WriteFile(filepath.Join(dir, "panels", "one.js"), []byte("export const icon = 'grid';\n"), 0o644)
	os.MkdirAll(filepath.Join(dir, "locales"), 0o755)
	for _, lang := range []string{"en", "sk"} {
		if err := os.WriteFile(filepath.Join(dir, "locales", lang+".json"), []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	ext := &extension{id: "demo", dirName: "demo", dirPath: dir, rev: 1}
	m := &Manager{exts: map[string]*extension{"demo": ext}}

	resolved := func() (doc struct {
		Panels  []map[string]any `json:"panels"`
		Locales []string         `json:"locales"`
	}) {
		raw, ok := m.ManifestJSON("demo")
		if !ok {
			t.Fatal("ManifestJSON(demo) did not resolve")
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("manifest is not valid JSON: %v", err)
		}
		return doc
	}

	doc := resolved()
	if len(doc.Panels) != 1 || str(doc.Panels[0], "id") != "one" || str(doc.Panels[0], "icon") != "grid" {
		t.Fatalf("panels = %v", doc.Panels)
	}
	if !slices.Equal(doc.Locales, []string{"en", "sk"}) {
		t.Fatalf("locales = %v", doc.Locales)
	}

	// Same rev: a file added meanwhile is not discovered; the cached bytes come back unchanged.
	os.WriteFile(filepath.Join(dir, "panels", "two.js"), []byte("export const icon = 'play';\n"), 0o644)
	first, _ := m.ManifestJSON("demo")
	again, ok := m.ManifestJSON("demo")
	if !ok || !bytes.Equal(first, again) {
		t.Error("a manifest at the same rev was resolved again")
	}
	if got := resolved(); len(got.Panels) != 1 {
		t.Fatalf("cached panels = %v, want the one from before the file change", got.Panels)
	}

	// A UI-file save bumps rev (ext.go), which is the cache key.
	m.mu.Lock()
	ext.rev++
	m.mu.Unlock()
	if got := resolved(); len(got.Panels) != 2 {
		t.Fatalf("panels after rev bump = %v, want both module files", got.Panels)
	}
	fresh, _ := m.ManifestJSON("demo")
	cached, _ := m.ManifestJSON("demo")
	if !bytes.Equal(fresh, cached) {
		t.Error("the resolved manifest was not cached for the new rev")
	}
}

// The HTTP mount prefixes and the UI-file set are resolved once, when the manifest is read: the route check runs on
// every HTTP request and the hot-reload check on every save, so neither may unmarshal the manifest or walk the
// panels folder again.
func TestManifestPrecomputedParts(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "panels"), 0o755)
	os.WriteFile(filepath.Join(dir, "panels", "operator.js"), []byte("export const icon = 'grid';\n"), 0o644)
	os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(`{
		"id": "demo", "backend": "./backend.js",
		"http": ["/ograf/v1", "/ograf/v1/", "/api/inner", "/ext/inner", "/files/inner", "not-a-prefix", "/media/*"],
		"panels": [{"id": "extra", "module": "./extra.js"}]
	}`), 0o644)
	ext, err := readManifest(dir, "demo")
	if err != nil {
		t.Fatal(err)
	}
	if got := ext.manifest.httpPrefixes(); !slices.Equal(got, []string{"/ograf/v1", "/ograf/v1"}) {
		t.Errorf("httpPrefixes = %v, want the two valid mounts (core paths and invalid prefixes dropped)", got)
	}
	if got := ext.manifest.backendEntry; got != "backend.js" {
		t.Errorf("backendEntry = %q, want the backend source file", got)
	}

	// Resolved once: the raw field is no longer consulted, and the UI set survives the folder disappearing.
	ext.manifest.HTTP = json.RawMessage(`"broken"`)
	if got := ext.manifest.httpPrefixes(); !slices.Equal(got, []string{"/ograf/v1", "/ograf/v1"}) {
		t.Errorf("httpPrefixes after the raw field changed = %v, want the precomputed list", got)
	}
	ui := ext.manifest.uiFiles(dir)
	if !ui["panels/operator.js"] || !ui["extra.js"] {
		t.Errorf("uiFiles = %v, want the discovered panel and the manifest-declared module", ui)
	}
	if err := os.RemoveAll(filepath.Join(dir, "panels")); err != nil {
		t.Fatal(err)
	}
	if got := ext.manifest.uiFiles(dir); len(got) != len(ui) {
		t.Errorf("uiFiles after the panels folder was removed = %v, want the precomputed set", got)
	}
}

// `"persist": false` on the extension's own properties is what keeps keys out of data/state.json.
func TestEphemeralPatterns(t *testing.T) {
	var m manifest
	json.Unmarshal([]byte(`{"properties": {
		"media.*.live": {"readOnly": true},
		"media.*.meter": {"persist": false},
		"media.status": {"readOnly": true, "persist": false},
		"channel.media.*": {"persist": false},
		"config.media.x": {"persist": true}
	}}`), &m)
	got := m.ephemeralPatterns("media")
	if !slices.Equal(got, []string{"media.*.meter", "media.status"}) {
		t.Fatalf("ephemeralPatterns = %v", got)
	}
	for key, want := range map[string]bool{
		"media.main.meter":     true,
		"media.main.meter.l":   true,
		"media.status":         true,
		"media.status.screens": true,
		"media.main.live":      false,
		"media.main.meters":    false,
		"media.main.file":      false,
	} {
		if coveredBy(key, got) != want {
			t.Errorf("coveredBy(%q) = %v, want %v", key, !want, want)
		}
	}
}

package hub

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// Schemas only drive UI; a bad entry is a warning, never a load failure. These cases pin what is accepted.
func TestSchemaIssues(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want int
	}{
		{"own exact key", `{"config.media.channels": {"type": "array"}}`, 0},
		{"own prefix", `{"media.>": {"type": "object"}}`, 0},
		{"own bus subject", `{"$bus.media.cmd.load": {"type": "object"}}`, 0},
		{"own bus wildcard", `{"$bus.media.fader.*": {"type": "number"}}`, 0},
		{"foreign kv key", `{"config.ograf.renderers": {"type": "object"}}`, 1},
		{"foreign bus subject", `{"$bus.ograf.cmd.play": {"type": "object"}}`, 1},
		{"schema is not an object", `{"config.media.x": "nope"}`, 1},
		{"null schema", `{"config.media.x": null}`, 1},
		{"malformed subject", `{"config.media..x": {"type": "object"}}`, 1},
		{"external ref", `{"config.media.x": {"$ref": "https://example.test/s.json"}}`, 1},
		{"local ref", `{"config.media.x": {"items": {"$ref": "#/$defs/a"}, "$defs": {"a": {"type": "string"}}}}`, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var m manifest
			if err := json.Unmarshal([]byte(`{"schemas":`+c.raw+`}`), &m); err != nil {
				t.Fatal(err)
			}
			if got := len(m.schemaIssues("media")); got != c.want {
				t.Errorf("schemaIssues() = %d issues, want %d: %v", got, c.want, m.schemaIssues("media"))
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

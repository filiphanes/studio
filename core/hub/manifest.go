package hub

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// manifest.json, read and checked. Everything here is pure: no KV, no processes, no HTTP.
//
//	panels  [{ id, title, icon, description, module: "./ui.js", i18n }]
//	outputs [{ id, title, url, i18n }]
//	schemas { "<kv key pattern>": { …JSON Schema… }, "$bus.<subject pattern>": { … } }
//	backend, http, ephemeral, config, i18n
//
// Locales are not declared: an extension's catalogs are the languages of its locales/*.json files.
//
// Persistence is not opt-in: every KV key under the extension's own id prefix is saved in data/state.json
// unless the manifest lists it in "ephemeral". Actions are not declared here either: a backend registers them
// at runtime with ctx.actions.register(), which writes actions.<ext>.<id> in KV (sdk/node, sdk/python, sdk/go).
// Schemas are served with the file (browsers read /ext/<id>/manifest.json once per rev); schemaIssues only
// warns about entries that cannot work, it never rewrites the manifest.
type manifest struct {
	ID          string                    `json:"id"`
	Name        string                    `json:"name"`
	Version     string                    `json:"version"`
	Description string                    `json:"description"`
	Author      json.RawMessage           `json:"author"`
	Enabled     *bool                     `json:"enabled"`
	Backend     json.RawMessage           `json:"backend"`
	Panels      json.RawMessage           `json:"panels"`
	Outputs     json.RawMessage           `json:"outputs"`
	Schemas     json.RawMessage           `json:"schemas"`
	HTTP        json.RawMessage           `json:"http"`
	Ephemeral   json.RawMessage           `json:"ephemeral"`
	I18n        map[string]map[string]any `json:"i18n"`
	Config      json.RawMessage           `json:"config"`
}

var (
	idRe         = regexp.MustCompile(`(?i)^[a-z0-9][a-z0-9_-]{0,63}$`)
	kvPrefixRe   = regexp.MustCompile(`^[\w-]+(\.[\w-]+)*\.?$`)
	httpPrefixRe = regexp.MustCompile(`^/[\w./-]+$`)
	localeRe     = regexp.MustCompile(`(?i)^[a-z]{2,3}([_-][a-z0-9]{2,8})*$`)
)

func readManifest(dirPath, dirName string) (*extension, error) {
	raw, err := os.ReadFile(filepath.Join(dirPath, "manifest.json"))
	if err != nil {
		return nil, err
	}
	var man manifest
	if err := json.Unmarshal(raw, &man); err != nil {
		return nil, fmt.Errorf("manifest.json: %w", err)
	}
	id := orStr(man.ID, dirName)
	if !idRe.MatchString(id) {
		return nil, fmt.Errorf("invalid extension id %q (use letters, digits, - and _)", id)
	}
	return &extension{id: id, dirName: dirName, dirPath: dirPath, manifest: man}, nil
}

func (m *manifest) hasBackend() bool {
	return len(m.Backend) > 0 && !bytes.Equal(m.Backend, []byte("null")) && !bytes.Equal(m.Backend, []byte(`""`)) && !bytes.Equal(m.Backend, []byte("false"))
}

func (m *manifest) name(id string) string { return orStr(m.Name, id) }

func (m *manifest) version() string { return orStr(m.Version, "0.0.0") }

// panels: the declared panels that can be loaded, each a plain ES module (loaded by URL, cache-busted by rev).
func (m *manifest) panels() []map[string]any {
	out := []map[string]any{}
	for _, p := range objList(m.Panels) {
		if !idRe.MatchString(str(p, "id")) || str(p, "module") == "" {
			continue
		}
		out = append(out, p)
	}
	return out
}

func (m *manifest) outputs() []map[string]any {
	out := []map[string]any{}
	for _, o := range objList(m.Outputs) {
		if idRe.MatchString(str(o, "id")) && str(o, "url") != "" {
			out = append(out, o)
		}
	}
	return out
}

// ephemeralPrefixes: "ephemeral" entries opt KV keys out of persistence; they must start with the extension's
// own id (warn says which were ignored). An entry covers the key itself and everything under it
// ("lyrics.live" covers "lyrics.live" and "lyrics.live.<anything>").
func (m *manifest) ephemeralPrefixes(id string, warn func(string)) []string {
	var raw []any
	json.Unmarshal(m.Ephemeral, &raw)
	ok := []string{}
	for _, p := range raw {
		s, isStr := p.(string)
		if isStr && strings.HasPrefix(s, id+".") && kvPrefixRe.MatchString(s) {
			ok = append(ok, strings.TrimSuffix(s, "."))
		} else {
			b, _ := json.Marshal(p)
			warn(fmt.Sprintf("\"ephemeral\" entry %s ignored (it must start with \"%s.\")", b, id))
		}
	}
	return ok
}

// httpPrefixes: the declared HTTP mount prefixes that may be mounted (not /api, /ext or /files).
func (m *manifest) httpPrefixes() []string {
	out := []string{}
	for _, p := range strList(m.HTTP) {
		if httpPrefixRe.MatchString(p) && !strings.HasPrefix(p, "/api/") && !strings.HasPrefix(p, "/ext/") && !strings.HasPrefix(p, "/files/") {
			out = append(out, strings.TrimRight(p, "/"))
		}
	}
	return out
}

// schemaIssues checks the extension's "schemas" map without rejecting the extension: a schema only drives UI,
// so a broken entry is a warning (the browser drops it too). Keys must be the extension's own KV keys
// ("<id>.…" / "config.<id>.…") or its own bus subjects ("$bus.<id>.…"), and $ref must stay inside the entry.
func (m *manifest) schemaIssues(id string) []string {
	raw := map[string]json.RawMessage{}
	if len(m.Schemas) > 0 && !bytes.Equal(m.Schemas, []byte("null")) {
		if err := json.Unmarshal(m.Schemas, &raw); err != nil {
			return []string{fmt.Sprintf("\"schemas\" ignored: %v", err)}
		}
	}
	issues := []string{}
	for pattern, schema := range raw {
		var obj map[string]any
		if json.Unmarshal(schema, &obj) != nil || obj == nil {
			issues = append(issues, fmt.Sprintf("\"schemas\" entry %q ignored: the schema must be an object", pattern))
			continue
		}
		if strings.HasPrefix(pattern, "$bus.") {
			subject := strings.TrimPrefix(pattern, "$bus.")
			if !isValidSubject(subject, true) || !strings.HasPrefix(subject, id+".") {
				issues = append(issues, fmt.Sprintf("\"schemas\" entry %q ignored: a bus schema must be this extension's subject (\"%s.…\")", pattern, id))
				continue
			}
		} else if !isValidSubject(pattern, true) || !(strings.HasPrefix(pattern, id+".") || strings.HasPrefix(pattern, "config."+id+".")) {
			issues = append(issues, fmt.Sprintf("\"schemas\" entry %q ignored: a KV schema must start with \"%s.\" or \"config.%s.\"", pattern, id, id))
			continue
		}
		if !localRefs(obj) {
			issues = append(issues, fmt.Sprintf("\"schemas\" entry %q ignored: only local $ref values (\"#/$defs/…\") are supported", pattern))
			continue
		}
	}
	sort.Strings(issues)
	return issues
}

// localRefs: every "$ref" in a schema points inside the same schema document.
func localRefs(v any) bool {
	switch x := v.(type) {
	case map[string]any:
		if ref, ok := x["$ref"].(string); ok && !strings.HasPrefix(ref, "#/") {
			return false
		}
		for _, child := range x {
			if !localRefs(child) {
				return false
			}
		}
	case []any:
		for _, child := range x {
			if !localRefs(child) {
				return false
			}
		}
	}
	return true
}

// uiFiles: the files whose change only needs a panel remount (no backend restart).
func (m *manifest) uiFiles() map[string]bool {
	norm := func(f string) string { return strings.TrimPrefix(f, "./") }
	ui := map[string]bool{}
	for _, p := range m.panels() {
		ui[norm(str(p, "module"))] = true
	}
	return ui
}

// localeLangs: an extension's catalogs are its locales/*.json files, the file name being the language.
// Nothing is declared in the manifest, so adding or removing a catalog is one file save (and a hot reload).
func localeLangs(dirPath string) []string {
	entries, err := os.ReadDir(filepath.Join(dirPath, "locales"))
	if err != nil {
		return []string{}
	}
	out := []string{}
	for _, e := range entries {
		lang, ok := strings.CutSuffix(e.Name(), ".json")
		if ok && !e.IsDir() && localeRe.MatchString(lang) {
			out = append(out, lang)
		}
	}
	sort.Strings(out)
	return out
}

// ── small JSON helpers ──

// objList decodes a JSON array of objects leniently (anything else → empty).
func objList(raw json.RawMessage) []map[string]any {
	var list []any
	if json.Unmarshal(raw, &list) != nil {
		return nil
	}
	out := []map[string]any{}
	for _, v := range list {
		if o, ok := v.(map[string]any); ok {
			out = append(out, o)
		}
	}
	return out
}

func strList(raw json.RawMessage) []string {
	var list []any
	json.Unmarshal(raw, &list)
	out := []string{}
	for _, v := range list {
		if s, ok := v.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func str(o map[string]any, k string) string {
	s, _ := o[k].(string)
	return s
}

func orDefault(v any, def any) any {
	if v == nil {
		return def
	}
	return v
}

func orStr(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

func nullable[T comparable](v T) any {
	var zero T
	if v == zero {
		return nil
	}
	return v
}

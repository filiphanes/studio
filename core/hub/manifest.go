package hub

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// manifest.json, read and checked. Everything here is pure: no KV, no processes, no HTTP.
//
//	panels  [{ id, module, icon, role }]   optional: panels/<id>.js files are panels without an entry (discoverPanels)
//	outputs [{ id, title, url, i18n }]
//	properties { "<kv key pattern>": { …JSON Schema… } }                       the extension's KV keys
//	commands   { "<id>": { input?, output?, keys?, scope?, safe?, idempotent? } } what an operator can run
//	events     { "<name>": { data?, subject? } }                                  what it announces / streams
//	contributes { "<ext>.<point>": { "<id>": { … } } }                         what it offers another extension
//	backend, http, config, i18n, enabled (absent = on)
//
// properties/commands/events are the extension's interface (state, the named changes an operator can run, and
// notifications), each with a JSON Schema (the subset in public/schema-registry.js). Locales are not declared: an
// extension's catalogs are the languages of its locales/*.json files.
//
// Persistence is not opt-in: every KV key under the extension's own id prefix is saved in data/state.json
// unless its property schema says `"persist": false`. The backend serves the declared commands (ctx.commands.register
// writes command.<ext>.<id> in KV while it runs). The declaration is served with the file (browsers read
// /ext/<id>/manifest.json once per rev); declarationIssues only warns about entries that cannot work, it never
// rewrites the manifest.
type manifest struct {
	ID          string                    `json:"id"`
	Name        string                    `json:"name"`
	Version     string                    `json:"version"`
	Enabled     json.RawMessage           `json:"enabled"`
	Backend     json.RawMessage           `json:"backend"`
	Panels      json.RawMessage           `json:"panels"`
	Properties  json.RawMessage           `json:"properties"`
	Commands    json.RawMessage           `json:"commands"`
	Events      json.RawMessage           `json:"events"`
	Contributes json.RawMessage           `json:"contributes"`
	HTTP        json.RawMessage           `json:"http"`
	I18n        map[string]map[string]any `json:"i18n"`
	Config      json.RawMessage           `json:"config"`
	// Files: `{ "managed": ["media"] }` — the folders of files/<id> where any client may rename and delete. With
	// the declaration, renaming or deleting anywhere else in the namespace takes the extension's own backend
	// (its STUDIO_FILES_TOKEN); without it every path of the namespace is open, as before.
	Files struct {
		Managed []string `json:"managed"`
	} `json:"files"`

	// Decoded once by readManifest, so the per-request HTTP route lookup and the hot-reload check never unmarshal a
	// manifest again: httpPaths (httpPrefixes), uiSet (uiFiles) and backendEntry (StaticDir's deny list).
	httpPaths    []string
	uiSet        map[string]bool
	backendEntry string
}

// reservedIDs are the top-level KV and subject namespaces the core owns: an extension id is its own top-level
// namespace (<id>.… keys and subjects, files/<id>, event.<id>.…), so it may not be one of these.
var reservedIDs = map[string]bool{
	"channel": true, "command": true, "config": true, "event": true, "ext": true, "files": true, "hub": true,
	"keymap": true, "layout": true, "panel": true, "presence": true,
	"shared": true, "studio": true, "timer": true,
}

var (
	idRe         = regexp.MustCompile(`(?i)^[a-z0-9][a-z0-9_-]{0,63}$`)
	httpPrefixRe = regexp.MustCompile(`^/[\w./-]+$`)
	localeRe     = regexp.MustCompile(`(?i)^[a-z]{2,3}([_-][a-z0-9]{2,8})*$`)
)

func readManifest(dirPath, dirName string) (*extension, error) {
	// The folder name comes from disk and is the extension's identity (its default id, the hot-reload watcher's key,
	// its files/<id> namespace): it becomes a KV key token (ext.<id>, config.ext.<id>, "<id>.…"), so a name that
	// cannot be one token can never work — its status record could not even be written. Reject it here, at the
	// boundary, instead of letting an invalid key reach the bucket; the id a manifest declares is checked below and
	// is a strict subset of a key token (letters, digits, - and _).
	if !isKeyToken(dirName) {
		return nil, fmt.Errorf("folder name %q is not one KV key token (letters, digits, - and _; no dots, spaces or wildcards)", dirName)
	}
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
	if reservedIDs[strings.ToLower(id)] {
		return nil, fmt.Errorf("extension id %q is reserved for the core (it is a top-level KV/subject namespace)", id)
	}
	// Resolve the folder-derived and per-request parts once, here: the HTTP route check runs on every request and
	// the hot-reload check on every save.
	man.httpPaths = man.parseHTTPPrefixes()
	man.uiSet = man.uiFiles(dirPath) // uiSet is still nil, so this walks panels/ once and is cached on the manifest
	man.backendEntry = backendEntry(man.Backend)
	return &extension{id: id, dirName: dirName, dirPath: dirPath, manifest: man}, nil
}

// backendEntry is the backend's source file relative to the extension folder ("" for none): the file static
// serving must refuse, so the backend's code is never served as a panel asset.
func backendEntry(raw json.RawMessage) string {
	var entry string
	if json.Unmarshal(raw, &entry) != nil || entry == "" {
		return ""
	}
	return strings.TrimPrefix(path.Clean(entry), "./")
}

func (m *manifest) hasBackend() bool {
	return len(m.Backend) > 0 && !bytes.Equal(m.Backend, []byte("null")) && !bytes.Equal(m.Backend, []byte(`""`)) && !bytes.Equal(m.Backend, []byte("false"))
}

// enabledDefault is the manifest's default enable state, what enabledValue falls back to when no config.ext.<id>
// key decides: an absent "enabled" means true, and a value that is not a boolean is ignored as true
// (declarationIssues warns about it).
func (m *manifest) enabledDefault() bool {
	b, ok := enabledBool(m.Enabled)
	return !ok || b
}

// enabledBool decodes the manifest's optional top-level "enabled": ok is false when it is absent or not exactly
// true or false (then the default applies and declarationIssues warns).
func enabledBool(raw json.RawMessage) (b, ok bool) {
	var v any
	if len(raw) > 0 && json.Unmarshal(raw, &v) == nil {
		b, ok = v.(bool)
	}
	return b, ok
}

func (m *manifest) name(id string) string { return orStr(m.Name, id) }

func (m *manifest) version() string { return orStr(m.Version, "0.0.0") }

// panels: the panels an extension offers, each a plain ES module (loaded by URL, cache-busted by rev). Every
// panels/<id>.js file is one (discoverPanels); a manifest "panels" entry adds a module elsewhere or overrides the
// discovered module or icon. Titles and descriptions are the locale keys panels.<id>[.description] in the extension's catalog.
func (m *manifest) panels(dirPath string) []map[string]any {
	byID := map[string]map[string]any{}
	ids := []string{}
	add := func(p map[string]any) {
		id := str(p, "id")
		if cur, ok := byID[id]; ok {
			for k, v := range p {
				cur[k] = v
			}
			return
		}
		byID[id] = p
		ids = append(ids, id)
	}
	for _, p := range discoverPanels(dirPath) {
		add(p)
	}
	for _, p := range objList(m.Panels) {
		if idRe.MatchString(str(p, "id")) {
			add(p)
		}
	}
	out := []map[string]any{}
	for _, id := range ids {
		if p := byID[id]; str(p, "module") != "" {
			out = append(out, p)
		}
	}
	return out
}

// panelIconRe reads a panel module's icon without running it: a literal `export const icon = 'name'`, the way
// bundlers read route configuration statically. The module can use the same export at runtime.
var panelIconRe = regexp.MustCompile(`(?m)^export\s+const\s+icon\s*=\s*['"]([A-Za-z0-9_-]+)['"]`)

// panelRoleRe reads the panel's role the same way (`export const role = 'operate'`): what the operator does with
// it, which groups the panel picker across extensions. Only the known roles count; the browser translates them.
var panelRoleRe = regexp.MustCompile(`(?m)^export\s+const\s+role\s*=\s*['"]([a-z]+)['"]`)

var panelRoles = map[string]bool{"operate": true, "browse": true, "inspect": true, "monitor": true, "sequence": true, "configure": true, "system": true}

// discoverPanels: every panels/<id>.js file of an extension is a panel with that id.
func discoverPanels(dirPath string) []map[string]any {
	entries, err := os.ReadDir(filepath.Join(dirPath, "panels"))
	if err != nil {
		return nil
	}
	out := []map[string]any{}
	for _, e := range entries {
		id, ok := strings.CutSuffix(e.Name(), ".js")
		if !ok || e.IsDir() || !idRe.MatchString(id) {
			continue
		}
		p := map[string]any{"id": id, "module": "panels/" + e.Name()}
		if f, err := os.Open(filepath.Join(dirPath, "panels", e.Name())); err == nil {
			head := make([]byte, 16<<10) // the icon export sits near the top
			n, _ := f.Read(head)
			f.Close()
			if m := panelIconRe.FindSubmatch(head[:n]); m != nil {
				p["icon"] = string(m[1])
			}
			if m := panelRoleRe.FindSubmatch(head[:n]); m != nil && panelRoles[string(m[1])] {
				p["role"] = string(m[1])
			}
		}
		out = append(out, p)
	}
	return out
}

// ephemeralPatterns: the extension's own properties ("<id>.…", wildcards allowed) whose schema says
// `"persist": false`. A pattern covers the matching keys and everything under them ("displays.status" covers
// "displays.status.<anything>" too). Core-persisted keys (config.<id>.…, channel.<id>.…) cannot opt out.
func (m *manifest) ephemeralPatterns(id string) []string {
	props := map[string]struct {
		Persist *bool `json:"persist"`
	}{}
	json.Unmarshal(m.Properties, &props)
	out := []string{}
	for pattern, p := range props {
		if p.Persist != nil && !*p.Persist && strings.HasPrefix(pattern, id+".") && isValidSubject(pattern, true) {
			out = append(out, pattern)
		}
	}
	sort.Strings(out)
	return out
}

// httpPrefixes: the declared HTTP mount prefixes that may be mounted (not /api, /ext or /files), resolved once by
// readManifest.
func (m *manifest) httpPrefixes() []string { return m.httpPaths }

func (m *manifest) parseHTTPPrefixes() []string {
	out := []string{}
	for _, p := range strList(m.HTTP) {
		if httpPrefixRe.MatchString(p) && !strings.HasPrefix(p, "/api/") && !strings.HasPrefix(p, "/ext/") && !strings.HasPrefix(p, "/files/") {
			out = append(out, strings.TrimRight(p, "/"))
		}
	}
	return out
}

var (
	declNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
	commandKV  = map[string]bool{"input": true, "output": true, "keys": true, "scope": true, "safe": true, "idempotent": true, "titleKey": true, "descriptionKey": true}
)

// declarationIssues checks "properties", "commands", "events" and the top-level "enabled" without rejecting the
// extension: a broken entry is a warning (the browser and the SDK drop it too). Properties must be the extension's
// own KV keys ("<id>.…", "config.<id>.…", "channel.<id>.…"), a stream event's subject its own ("<id>.…"), and
// every $ref must stay inside its schema.
func (m *manifest) declarationIssues(id string) []string {
	issues := []string{}
	add := func(format string, a ...any) { issues = append(issues, fmt.Sprintf(format, a...)) }
	if len(m.Enabled) > 0 {
		if _, ok := enabledBool(m.Enabled); !ok {
			add(`"enabled" ignored: it must be true or false`)
		}
	}
	objects := func(field string, raw json.RawMessage) map[string]json.RawMessage {
		out := map[string]json.RawMessage{}
		if len(raw) > 0 && !bytes.Equal(raw, []byte("null")) && json.Unmarshal(raw, &out) != nil {
			add("%q ignored: it must be an object", field)
		}
		return out
	}
	schemaOK := func(where string, v any) bool {
		obj, ok := v.(map[string]any)
		if !ok {
			add("%s ignored: the schema must be an object", where)
			return false
		}
		if !localRefs(obj) {
			add("%s ignored: only local $ref values (\"#/$defs/…\") are supported", where)
			return false
		}
		return true
	}
	for pattern, raw := range objects("properties", m.Properties) {
		where := fmt.Sprintf("property %q", pattern)
		var schema any
		json.Unmarshal(raw, &schema)
		if !isValidSubject(pattern, true) || !(strings.HasPrefix(pattern, id+".") || strings.HasPrefix(pattern, "config."+id+".") || strings.HasPrefix(pattern, "channel."+id+".")) {
			add("%s ignored: a property must start with \"%s.\", \"config.%s.\" or \"channel.%s.\"", where, id, id, id)
			continue
		}
		if obj, ok := schema.(map[string]any); ok {
			if persist, has := obj["persist"]; has {
				if b, isBool := persist.(bool); !isBool {
					add("%s: persist must be true or false", where)
				} else if !b && !strings.HasPrefix(pattern, id+".") {
					add("%s: only the extension's own keys (\"%s.…\") can opt out of persistence", where, id)
				}
			}
		}
		schemaOK(where, schema)
	}
	for name, raw := range objects("commands", m.Commands) {
		where := fmt.Sprintf("command %q", name)
		var def map[string]any
		if !declNameRe.MatchString(name) || json.Unmarshal(raw, &def) != nil || def == nil {
			add("%s ignored: the id must match %s and the declaration be an object", where, declNameRe)
			continue
		}
		for k, v := range def {
			switch {
			case !commandKV[k]:
				add("%s: unknown member %q", where, k)
			case k == "input" || k == "output":
				schemaOK(where+" "+k, v)
			case k == "scope" && v != "global" && v != "panel":
				add("%s: scope must be \"global\" or \"panel\"", where)
			}
		}
	}
	for name, raw := range objects("events", m.Events) {
		where := fmt.Sprintf("event %q", name)
		var def map[string]any
		if !declNameRe.MatchString(name) || json.Unmarshal(raw, &def) != nil || def == nil {
			add("%s ignored: the name must match %s and the declaration be an object", where, declNameRe)
			continue
		}
		if subject, ok := def["subject"]; ok {
			if s, _ := subject.(string); !isValidSubject(s, true) || !strings.HasPrefix(s, id+".") {
				add("%s ignored: a stream's subject must be this extension's (\"%s.…\")", where, id)
				continue
			}
		}
		if data, ok := def["data"]; ok {
			schemaOK(where+" data", data)
		}
	}
	// "contributes": entries another extension (the point's owner) gives meaning to; only the shape is checked.
	for point, raw := range objects("contributes", m.Contributes) {
		where := fmt.Sprintf("contribution point %q", point)
		owner, name, ok := strings.Cut(point, ".")
		entries := map[string]json.RawMessage{}
		if !ok || !idRe.MatchString(owner) || !declNameRe.MatchString(name) || json.Unmarshal(raw, &entries) != nil {
			add("%s ignored: it must be \"<extension>.<name>\" and hold an object of entries", where)
			continue
		}
		for id, entry := range entries {
			var obj map[string]any
			if !declNameRe.MatchString(id) || json.Unmarshal(entry, &obj) != nil || obj == nil {
				add("%s: entry %q ignored: the id must match %s and the entry be an object", where, id, declNameRe)
			}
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

// uiFiles: the files whose change only needs a panel remount (no backend restart); everything under panels/
// is UI too (isUIFile). Resolved by readManifest, so a save costs no folder walk.
func (m *manifest) uiFiles(dirPath string) map[string]bool {
	if m.uiSet != nil {
		return m.uiSet
	}
	norm := func(f string) string { return strings.TrimPrefix(f, "./") }
	ui := map[string]bool{}
	for _, p := range m.panels(dirPath) {
		ui[norm(str(p, "module"))] = true
	}
	// Modules an extension contributes to another one's host (an Inspector editor, a Library source) are UI too:
	// saving one remounts it instead of restarting the backend.
	points := map[string]map[string]json.RawMessage{}
	json.Unmarshal(m.Contributes, &points) // shape problems are reported by declarationIssues
	for _, entries := range points {
		for _, raw := range entries {
			var e struct {
				Module string `json:"module"`
			}
			if json.Unmarshal(raw, &e) == nil && e.Module != "" {
				ui[norm(e.Module)] = true
			}
		}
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

func orStr(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

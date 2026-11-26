package hub

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/nats-io/nats.go"
)

// Manager orchestrates extensions: it discovers ext/<id>/manifest.json and, for each known one, restores its
// persisted KV keys and runs its backend when enabled. The parts live elsewhere:
//
//	manifest.go  reading and checking manifests (pure)       process.go   a backend's process lifecycle
//	runtime.go   how a backend is started (Node/Python/exec) control.go   the NATS service studio-hub
//	watch.go     polling the folder for hot reload
//
// Nothing an extension declares is copied into KV: browsers read the resolved manifest (/ext/<id>/manifest.json,
// ManifestJSON) once per rev and derive panels, outputs and commands from it plus the status record, so a crashed
// or disabled extension leaves no stale record behind.
//
// Backends are plain NATS clients of the embedded server, in any language. Their contract: environment variables
// (process.go), ext.<id>.ready once up, ext.<id>.shutdown / stdin EOF to stop, ext.<id>.http for HTTP mounts.
// KV written here: ext.<id> (the status record everyone reads) and config.ext.<id> ({ enabled }).

type extension struct {
	id, dirName, dirPath string
	manifest             manifest
	rev                  int
	manifestJSON         []byte // the resolved /ext/<id>/manifest.json, immutable for one rev
	manifestRev          int    // the rev manifestJSON was resolved from
	sup                  *Supervisor
	stdin                io.WriteCloser
	status               string
	runtime              string
	pid                  int
	startedAt            int64
	lastExit             map[string]any
	lastError            *string
	stderrTail           []string
	opMu                 sync.Mutex
}

type Manager struct {
	cfg  *Config
	dir  string
	kv   *KV
	nc   *nats.Conn
	log  *Logger
	pers *Persist

	// firstRev is every extension's rev at discovery: the hub's start time, so revs never repeat across hub runs
	// (browsers import panel modules as ?rev=N and keep them per URL; a rev reused after a restart would hand an
	// open station the module it loaded before).
	firstRev int

	mu           sync.RWMutex
	exts         map[string]*extension
	shuttingDown bool
	scanMu       sync.Mutex
	watcher      *pollWatcher
}

func newManager(cfg *Config, kv *KV, nc *nats.Conn, pers *Persist, log *Logger) *Manager {
	return &Manager{cfg: cfg, dir: cfg.ExtDir, kv: kv, nc: nc, pers: pers, log: log, exts: map[string]*extension{},
		firstRev: int(time.Now().UnixMilli())}
}

func (m *Manager) Init() error {
	if err := os.MkdirAll(m.dir, 0o755); err != nil {
		return err
	}
	if _, err := m.nc.Subscribe("ext.*.ready", m.onReady); err != nil {
		return err
	}
	if err := addControlService(m.nc, m.cfg.Version, m); err != nil {
		return err
	}
	m.scan(false)
	m.watcher = newPollWatcher(m.dir, m.cfg.WatchEvery, m.onFsChanges, m.log)
	return nil
}

// ───────────────────────── discovery and the enable/disable steps ─────────────────────────

func (m *Manager) scan(restart bool) {
	m.scanMu.Lock()
	defer m.scanMu.Unlock()
	found := map[string]bool{}
	entries, err := os.ReadDir(m.dir)
	if err != nil {
		m.log.Warn("cannot read %s: %v", m.dir, err)
	}
	for _, d := range entries {
		if !d.IsDir() || strings.HasPrefix(d.Name(), ".") || d.Name() == "node_modules" {
			continue
		}
		dirPath := filepath.Join(m.dir, d.Name())
		if !exists(filepath.Join(dirPath, "manifest.json")) {
			continue
		}
		rec, err := readManifest(dirPath, d.Name())
		if err != nil {
			m.log.Error("extension %q failed to load: %v", d.Name(), err)
			continue
		}
		if found[rec.id] {
			m.log.Warn("duplicate extension id %q in %s, skipped", rec.id, d.Name())
			continue
		}
		found[rec.id] = true
		m.mu.Lock()
		if ext := m.exts[rec.id]; ext != nil {
			ext.manifest, ext.dirPath, ext.dirName = rec.manifest, rec.dirPath, rec.dirName
			ext.rev++
		} else {
			rec.rev, rec.status = m.firstRev, "stopped"
			m.exts[rec.id] = rec
			m.log.Info("extension discovered: %s (%s v%s)", rec.id, rec.manifest.name(rec.id), rec.manifest.version())
		}
		m.mu.Unlock()
	}
	m.mu.RLock()
	var removed, all []*extension
	for id, ext := range m.exts {
		if found[id] {
			all = append(all, ext)
		} else {
			removed = append(removed, ext)
		}
	}
	m.mu.RUnlock()
	for _, ext := range removed {
		m.stop(ext)
		m.mu.Lock()
		delete(m.exts, ext.id)
		m.mu.Unlock()
		m.kv.Delete("ext." + ext.id)
		m.log.Info("extension removed: %s", ext.id)
	}
	slices.SortFunc(all, func(a, b *extension) int { return strings.Compare(a.id, b.id) })
	for _, ext := range all {
		m.apply(ext, restart)
	}
}

// shellExtension holds the shell's own panels, the Extensions panel among them: it is always enabled, or nothing
// in the UI could enable it again.
const shellExtension = "shell"

func (m *Manager) isEnabled(ext *extension) bool {
	if ext.id == shellExtension {
		return true
	}
	var cfg struct {
		Enabled *bool `json:"enabled"`
	}
	if m.kv.GetInto("config.ext."+ext.id, &cfg) && cfg.Enabled != nil {
		return *cfg.Enabled
	}
	return ext.manifest.Enabled == nil || *ext.manifest.Enabled
}

// apply brings an extension to its wanted state. Every known extension's saved KV keys are restored first (a
// disabled one's state stays visible in KV, cues and links); an enabled one then gets its backend started.
func (m *Manager) apply(ext *extension, restart bool) {
	ext.opMu.Lock()
	defer ext.opMu.Unlock()
	// Registered whether enabled or not: persistence covers every "<id>." key minus its `"persist": false` properties.
	m.pers.Register(ext.id, ext.manifest.ephemeralPatterns(ext.id))
	m.pers.Restore(ext.id)
	for _, issue := range ext.manifest.declarationIssues(ext.id) {
		m.log.Warn("extension %s: %s", ext.id, issue)
	}
	if m.isEnabled(ext) {
		if ext.manifest.hasBackend() {
			if restart && ext.sup != nil && ext.sup.Running() {
				m.stop(ext)
			}
			if ext.sup == nil || (!ext.sup.Running() && !ext.sup.Pending()) {
				m.start(ext)
			}
		} else {
			m.mu.Lock()
			ext.status = "ui-only"
			m.mu.Unlock()
		}
	} else {
		m.stop(ext)
		m.mu.Lock()
		ext.status = "disabled"
		m.mu.Unlock()
	}
	m.mu.Lock()
	m.publish(ext)
	m.mu.Unlock()
}

// ───────────────────────── the status record ext.<id> ─────────────────────────

// info is the ext.<id> record: the backend's dynamic state, plus the catalogs derived from its locales/ folder.
// The static manifest (name, description, version, author, panels, outputs, i18n, backend) is served at
// /ext/<id>/manifest.json and fetched by the browser once per rev; copying it into every status update is
// what made this value large.
func (m *Manager) info(ext *extension) map[string]any {
	restarts := 0
	if ext.sup != nil {
		restarts = ext.sup.Restarts()
	}
	rec := map[string]any{"enabled": m.isEnabled(ext), "status": ext.status, "restarts": restarts, "rev": ext.rev}
	if ext.runtime != "" {
		rec["runtime"] = ext.runtime
	}
	if ext.pid != 0 {
		rec["pid"] = ext.pid
	}
	if ext.startedAt != 0 {
		rec["startedAt"] = ext.startedAt
	}
	if ext.lastExit != nil {
		rec["lastExit"] = ext.lastExit
	}
	if ext.lastError != nil {
		rec["lastError"] = *ext.lastError
	}
	return rec
}

// publish writes ext.<id>; m.mu held.
func (m *Manager) publish(ext *extension) {
	m.kv.PutValue("ext."+ext.id, m.info(ext))
}

// ───────────────────────── lookups for the HTTP side ─────────────────────────

// HTTPRoute finds the extension that declared the longest prefix of pathname ("http": ["/ograf/v1"]).
func (m *Manager) HTTPRoute(pathname string) (id, prefix, status string, ok bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, ext := range m.exts {
		if !ext.manifest.hasBackend() || ext.status == "disabled" {
			continue
		}
		for _, p := range ext.manifest.httpPrefixes() {
			if (pathname == p || strings.HasPrefix(pathname, p+"/")) && len(p) > len(prefix) {
				id, prefix, status, ok = ext.id, p, ext.status, true
			}
		}
	}
	return
}

// StaticDir returns an extension's folder and the backend file that must not be served.
func (m *Manager) StaticDir(id string) (dir, deny string, ok bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	ext := m.exts[id]
	if ext == nil {
		return "", "", false
	}
	var entry string
	if json.Unmarshal(ext.manifest.Backend, &entry) == nil && entry != "" {
		deny = strings.TrimPrefix(path.Clean(entry), "./")
	}
	return ext.dirPath, deny, true
}

func (m *Manager) HasExtension(id string) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.exts[id] != nil
}

// ManifestJSON is /ext/<id>/manifest.json: the file as written, with what the hub resolves from the folder —
// "panels" (every panels/<id>.js plus manifest entries, with their icons) and "locales" (the locales/*.json
// languages). Browsers fetch it once per rev; a UI-file save bumps rev, so a new panel or catalog shows up. A
// resolved manifest is immutable for one rev, so it is cached: every request after the first is a copy of the
// slice header, no disk reads and no panel-folder walk.
func (m *Manager) ManifestJSON(id string) ([]byte, bool) {
	m.mu.RLock()
	ext := m.exts[id]
	if ext == nil {
		m.mu.RUnlock()
		return nil, false
	}
	if ext.manifestJSON != nil && ext.manifestRev == ext.rev {
		out := ext.manifestJSON
		m.mu.RUnlock()
		return out, true
	}
	dirPath, rev := ext.dirPath, ext.rev
	m.mu.RUnlock()

	raw, err := os.ReadFile(filepath.Join(dirPath, "manifest.json"))
	if err != nil {
		return nil, false
	}
	doc := map[string]any{}
	var man manifest
	if json.Unmarshal(raw, &doc) != nil || json.Unmarshal(raw, &man) != nil {
		return nil, false
	}
	doc["panels"] = man.panels(dirPath)
	doc["locales"] = localeLangs(dirPath)
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, false
	}
	m.mu.Lock()
	// Cache only if this is still the same extension at the same rev: a reload during the reads above bumps rev,
	// and its own call resolves the new manifest.
	if m.exts[id] == ext && ext.rev == rev {
		ext.manifestJSON, ext.manifestRev = out, rev
	}
	m.mu.Unlock()
	return out, true
}

// ───────────────────────── operations (used by control.go and hot reload) ─────────────────────────

func (m *Manager) get(id string) (*extension, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if ext := m.exts[id]; ext != nil {
		return ext, nil
	}
	return nil, fmt.Errorf("unknown extension %q", id)
}

func (m *Manager) Toggle(id string, enabled bool) error {
	ext, err := m.get(id)
	if err != nil {
		return err
	}
	if id == shellExtension && !enabled {
		return fmt.Errorf("the %s extension holds the Extensions panel and cannot be disabled", id)
	}
	key := "config.ext." + id
	cfg := map[string]any{}
	m.kv.GetInto(key, &cfg)
	cfg["enabled"] = enabled
	if _, err := m.kv.PutValue(key, cfg); err != nil {
		return err
	}
	if ext.sup != nil {
		ext.sup.ResetBackoff()
	}
	m.log.Info("extension %s %s", id, map[bool]string{true: "enabled", false: "disabled"}[enabled])
	m.apply(ext, false)
	return nil
}

func (m *Manager) Restart(id string) error {
	ext, err := m.get(id)
	if err != nil {
		return err
	}
	if !ext.manifest.hasBackend() {
		return fmt.Errorf("%q has no backend", id)
	}
	if !m.isEnabled(ext) {
		return fmt.Errorf("%q is disabled", id)
	}
	ext.opMu.Lock()
	defer ext.opMu.Unlock()
	if ext.sup != nil {
		ext.sup.ResetBackoff()
	}
	m.stop(ext)
	m.start(ext)
	return nil
}

// Kill SIGKILLs the backend to simulate a hard driver crash.
func (m *Manager) Kill(id string) error {
	ext, err := m.get(id)
	if err != nil {
		return err
	}
	if ext.sup == nil || !ext.sup.Running() {
		return fmt.Errorf("%q has no running backend", id)
	}
	m.log.Warn("[%s] killing backend (simulated crash)", id)
	ext.sup.Kill()
	return nil
}

// Reload re-reads one extension's manifest and restarts it; with no id it rescans the extensions folder.
func (m *Manager) Reload(id string) error {
	if id == "" {
		m.scan(true)
		return nil
	}
	ext, err := m.get(id)
	if err != nil {
		return err
	}
	rec, err := readManifest(ext.dirPath, ext.dirName)
	if err != nil {
		return fmt.Errorf("manifest error: %v", err)
	}
	m.mu.Lock()
	ext.manifest = rec.manifest
	ext.rev++
	rev := ext.rev
	m.mu.Unlock()
	if ext.sup != nil {
		ext.sup.ResetBackoff()
	}
	m.log.Info("extension %s reloaded (rev %d)", id, rev)
	m.apply(ext, true)
	return nil
}

func (m *Manager) Shutdown() {
	m.mu.Lock()
	m.shuttingDown = true
	all := make([]*extension, 0, len(m.exts))
	for _, e := range m.exts {
		all = append(all, e)
	}
	m.mu.Unlock()
	if m.watcher != nil {
		m.watcher.Stop()
	}
	var wg sync.WaitGroup
	for _, e := range all {
		wg.Add(1)
		go func() { defer wg.Done(); m.stop(e) }()
	}
	wg.Wait()
}

// ───────────────────────── hot reload ─────────────────────────

var uiExtRe = regexp.MustCompile(`(?i)\.(css|html|svg|png|jpe?g|webp|woff2?)$`)

// onFsChanges handles one debounced batch: new, removed or broken folders mean one rescan (which starts what
// it discovers); edits inside known extensions hot-reload just those.
func (m *Manager) onFsChanges(changes map[string][]string) {
	m.mu.RLock()
	shutting := m.shuttingDown
	known := map[string]*extension{}
	for _, e := range m.exts {
		known[e.dirName] = e
	}
	m.mu.RUnlock()
	if shutting {
		return
	}
	rescan := false
	for dirName := range changes {
		if ext := known[dirName]; ext == nil || !exists(filepath.Join(ext.dirPath, "manifest.json")) {
			rescan = true
			delete(known, dirName)
		}
	}
	if rescan {
		m.scan(false)
	}
	for dirName, files := range changes {
		if ext := known[dirName]; ext != nil {
			m.onFsChange(ext, files)
		}
	}
}

// onFsChange: UI files (panel modules and panels/, locales, styles, images) bump `rev` so open panels remount;
// anything else (the manifest, backend code) reloads the extension and restarts its backend.
func (m *Manager) onFsChange(ext *extension, files []string) {
	m.mu.RLock()
	ui := ext.manifest.uiFiles(ext.dirPath)
	m.mu.RUnlock()
	for _, f := range files {
		if f == "" || f == "manifest.json" || !(ui[f] || strings.HasPrefix(f, "panels/") || strings.HasPrefix(f, "locales/") || uiExtRe.MatchString(f)) {
			m.log.Info("[%s] files changed (%s); reloading backend + UI", ext.id, strings.Join(files, ", "))
			if err := m.Reload(ext.id); err != nil {
				m.log.Error("hot reload failed: %v", err)
			}
			return
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	ext.rev++
	m.log.Info("[%s] UI changed (%s); hot-reloading panels (rev %d)", ext.id, strings.Join(files, ", "), ext.rev)
	m.publish(ext)
}
